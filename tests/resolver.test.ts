import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { openDb } from "../src/db.js";
import { appendEvent, latestEventOfTask, listEvents, RESOLVER_COUNTERPART_REF, TASK_DIFF_START_REF } from "../src/events.js";
import type { ConflictedPath } from "../src/git.js";
import type { GitHubAuth } from "../src/github-auth.js";
import { submitAnswer } from "../src/human-verbs.js";
import { landingBlock, raiseRootResolver, registerLocalMergeQuestion, registerPrPromotionFailureQuestion } from "../src/landing.js";
import { answerQuestion, cancelResolverByBoard, cancelTaskDirectly, completeTask, declarePremiseBreach, decomposeTask, getTask, hasUnfinishedChildren, humanDecomposeTask, listChildren, liveCatchUpWorkbench, mergeBackNeedsWorkbench, nextCatchUpReceiver, nextSlotTask, openLocalMergeQuestionIds, openPrPromotionQuestionIds, pickupTask, questionBlocking, registerResolver, registerTask, resolverMarkOf, resolverRaisedInPeriod, settleQuestionAsObserved, type Task, taskHistoryRows } from "../src/tasks.js";
import { sessionInTeardown, stopRunningTaskByBoard } from "../src/teardown.js";
import { workbenchPath } from "../src/workbench.js";
import { acceptWorkerTip, boardRefWriter, catchUpTaskBranch, judgedPairRetirement, mergeTaskToProtected, prepareConflictHandoff, type RunPlace, releaseWorkspace, resolutionNeedsReview, settleCleanResolverAtPickup, taskDiff, undeliveredAtStart, type WorkspaceConfig } from "../src/workspace.js";
import { unusedLanding } from "./fakes.js";
import {
  AS_AGENT,
  addSubmodule,
  boardAdvancesTaskBranch,
  CLEAN_LANDING_INTAKE,
  checkoutTaskBranch,
  commitWork,
  completeAtGate,
  completeOnTaskBranch,
  decomposeTaskViaWorker,
  deliverMergeBacksNow,
  failEventInsert,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  leaveBaseline,
  makeLandingWorkspace,
  makeWorkspace,
  prepareAtPickup,
  rememberFixtureHeadRepos,
  SETUP_REF_WRITE,
  seedOtherTaskBranch,
  seedTaskBranch,
  settleReviews,
  submoduleSource,
  WORK_COMPLETION,
} from "./harness.js";
import { conflictedResolver, resolveConflict } from "./resolver-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0482 決定6 / ADR 0492 決定3: 解き手(根の書く先 `task/<root>` に保護ブランチを merge する子)の完了の門と差分

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-12T00:00:00.000Z");
/** 根を実装した担い手 —— 解き手の assignee はこれを写す(ADR 0459 決定1)。 */
const EXECUTOR = "kani";
const COUNTERPART = "refs/remotes/origin/main";

/** done の根 —— `task/<root>` は `file` を変え、origin の保護ブランチも同じ行を変えた(内容は `sides` の根の側・保護ブランチの側)。`protectedSide` は
 *  保護ブランチ側に足す内容(publisher の clone で commit して push する)。名前の場所の写し `refs/remotes/origin/main` はその後に引く。 */
async function conflictedRoot(
  name: string,
  protectedSide: (publisher: string, ws: WorkspaceConfig, db: ReturnType<typeof openDb>) => void | Promise<void> = () => {},
  file = "conflict.txt",
  sides: [string | Buffer, string | Buffer] = ["root version\n", "protected version\n"],
) {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const { workspace: ws } = await makeLandingWorkspace(name);
  rememberFixtureHeadRepos(db);
  const root = registerTask(db, { type: "work", title: "root", purpose: "ship the root change", completion_criteria: "the PR exists" }, NOW, ...HUMAN_WEBUI);
  checkoutTaskBranch(db, ws, root.id);
  commitWork(ws.path, file, sides[0]);
  git(ws.path, "checkout", "main");
  completeOnTaskBranch(db, root, EXECUTOR, NOW);
  settleReviews(db, NOW);
  const publisher = await tempDir("tidepool-protected-side-");
  git(publisher, "clone", ws.repo!, ".");
  commitWork(publisher, file, sides[1]);
  await protectedSide(publisher, ws, db);
  git(publisher, "push", "origin", "main");
  git(ws.path, "fetch", "origin", "main");
  return { db, ws, root: getTask(db, root.id)! };
}

/** 根の子として拾った work の checkout で、名前の場所の保護ブランチを merge し、conflict を両側を並べて解いて commit する。 */
async function childMergingProtected(db: ReturnType<typeof openDb>, ws: WorkspaceConfig, root: Task) {
  const registered = registerTask(db, { type: "work", parent_id: root.id, title: "merge main", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const child = pickupTask(db, registered, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, child);
  git(place.path, "fetch", "--quiet", ws.path, "refs/remotes/origin/main:refs/protected");
  expect(() => git(place.path, "merge", "--quiet", "refs/protected")).toThrow();
  writeFileSync(join(place.path, "conflict.txt"), "root version\nprotected version\n");
  git(place.path, "add", "-A");
  git(place.path, "commit", "--quiet", "--no-edit");
  return { child, place };
}

/** worker の tip を書く口を完了で呼ぶ。拒否は DomainError。 */
const gate = (db: ReturnType<typeof openDb>, child: Task, place: RunPlace) => acceptWorkerTip(db, place, child.id, NOW, "completion_gate");

// 解き手でない子は今どおり —— 保護ブランチ側から来た path も子の差分に数える(ADR 0482 決定6 は解き手の始点だけを置き換える)
it("解き手でない子が保護ブランチを merge すると、門は、保護ブランチ側の人間しか書けない path を子の変更として拒む", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-char-human-only", (publisher) => commitWork(publisher, ".mcp.json", "{}\n"));
  const { child, place } = await childMergingProtected(db, ws, root);

  expect(() => gate(db, child, place)).toThrow(/this path is written only by a human;[^\n]*\n- \.mcp\.json$/);
});

it("解き手でない子が保護ブランチを merge すると、門は保護ブランチ側の gitlink を子の変更として拒む", async () => {
  const source = await submoduleSource("resolver-char-gitlink-source");
  const { db, ws, root } = await conflictedRoot("resolver-char-gitlink", (publisher) => {
    addSubmodule(publisher, source);
    git(publisher, "commit", "--quiet", "-m", "add the library as a submodule");
  });
  const { child, place } = await childMergingProtected(db, ws, root);

  expect(() => gate(db, child, place)).toThrow(/adds or advances a submodule \(gitlink\)[^\n]*\n- mod$/);
});

it("保護ブランチの履歴にある別の task の commit は、保護ブランチを merge した子の門で拒まれない", async () => {
  let other: Task | undefined;
  const { db, ws, root } = await conflictedRoot("resolver-char-other-task", (publisher, workspace, board) => {
    other = registerTask(board, { type: "work", title: "other", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
    checkoutTaskBranch(board, workspace, other.id, "origin/main");
    commitWork(workspace.path, "other.txt", "other\n");
    git(workspace.path, "checkout", "main");
    git(publisher, "fetch", "--quiet", workspace.path, `task/${other.id}:landed`);
    git(publisher, "merge", "--quiet", "--no-ff", "--no-edit", "landed");
  });
  const { child, place } = await childMergingProtected(db, ws, root);

  expect(() => gate(db, child, place)).not.toThrow();
  expect(git(ws.path, "merge-base", "--is-ancestor", `task/${other!.id}`, `task/${child.id}`)).toBe("");
});

/** 根の解き手を登録して拾い、checkout を開く(相手側は名前の場所の origin の保護ブランチの写し)。 */
async function pickedResolver(db: ReturnType<typeof openDb>, ws: WorkspaceConfig, root: Task) {
  const registered = registerResolver(db, root, { mark: { target: `task/${root.id}`, counterpart: COUNTERPART }, conflicted: ["conflict.txt"], prNumber: 7 }, NOW)!;
  const resolver = pickupTask(db, registered, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, resolver);
  return { resolver, place };
}

/** 解き手が進行中の merge を両側を並べて解き、commit する。 */
function resolveAndCommit(place: RunPlace) {
  writeFileSync(join(place.path, "conflict.txt"), "root version\nprotected version\n");
  git(place.path, "add", "-A");
  git(place.path, "commit", "--quiet", "--no-edit");
}

it("託した解き手は cancelled になり、分析つきの question が途中の merge commit から開いた作業台を指し、review を受けていないことと、直す所が無ければ commit せずに答えてよいことを言う", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-handoff");
  const { resolver, place } = await pickedResolver(db, ws, root);
  const base = await tempDir("tidepool-workbenches-");
  const target = `task/${root.id}`;
  const original = git(ws.path, "rev-parse", target);
  const analysis = "conflict.txt changes the default. Both defaults are valid. Keep the protected branch default for compatibility.";
  git(place.path, "add", "conflict.txt");
  git(place.path, "commit", "--quiet", "--no-edit");
  const partial = git(place.path, "rev-parse", "HEAD");

  const question = prepareConflictHandoff(db, resolver, place, base, analysis, NOW)(EXECUTOR, NOW);

  expect(getTask(db, resolver.id)?.status).toBe("cancelled");
  expect(latestEventOfTask(db, resolver.id, "task_cancelled")).toMatchObject({ actor_id: EXECUTOR, payload: { resolver_handoff: { question_id: question.id, tip: partial } } });
  expect(question).toMatchObject({ parent_id: root.id, status: "todo" });
  expect(question.purpose).toContain(analysis);
  expect(liveCatchUpWorkbench(db, root.id, COUNTERPART)).toBe(question.id);
  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe("workbench");
  const workbench = workbenchPath(base, { task: root.id }, `task/${resolver.id}`);
  expect(question.purpose).toContain(
    `${workbench}. This resolution has not been reviewed, so check it before you take it in. ` +
      `If anything needs fixing, such as remaining conflict markers, fix it and commit on ${target}, keeping ${partial} in its history. ` +
      "If nothing does, you do not need to commit. Then answer `take in`.",
  );
  expect(git(workbench, "rev-parse", target)).toBe(partial);
  expect(git(workbench, "show", "HEAD:conflict.txt")).toContain("<<<<<<<");
  expect(git(ws.path, "rev-parse", target)).toBe(original);
});

it("解き手は merge の途中も、merge commit の後に残った未 commit の作業も託せない", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-handoff-refuses-uncommitted");
  const { resolver, place } = await pickedResolver(db, ws, root);
  const base = await tempDir("tidepool-workbenches-");
  const prepare = () => prepareConflictHandoff(db, resolver, place, base, "A human chooses the default.", NOW);
  const branch = `task/${resolver.id}`;
  const original = git(ws.path, "rev-parse", branch);

  expect(prepare).toThrow(/`git merge` is in progress/);
  resolveAndCommit(place);
  writeFileSync(join(place.path, "conflict.txt"), "an uncommitted edit\n");
  expect(prepare).toThrow(/uncommitted changes/);

  expect(getTask(db, resolver.id)?.status).toBe("in_progress");
  expect(liveCatchUpWorkbench(db, root.id, COUNTERPART)).toBeUndefined();
  expect(git(ws.path, "rev-parse", branch)).toBe(original);
});

// ADR 0539 決定1 / ADR 0482 決定11: 引き渡しが掛ける判定とその順 —— 全部に当たる checkout を、名指された1つずつ直していく
it("引き渡しは、他の task の commit、ブランチ外の作業、記録した値を欠く tip、人間しか書けない path、入れ子の repo、信頼できない指示の file、未 commit の変更をこの順に `hand_conflict_to_human` を名指して拒み、その間 task/<id> を動かさない", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-handoff-refusals");
  const { resolver, place } = await pickedResolver(db, ws, root);
  const base = await tempDir("tidepool-workbenches-");
  const branch = `task/${resolver.id}`;
  const original = git(ws.path, "rev-parse", branch);
  const written = () => listEvents(db, resolver.id).filter(({ kind }) => kind === "ref_written");
  const before = written();
  const other = registerTask(db, { type: "work", title: "the other root", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  seedOtherTaskBranch(db, ws, other.id);
  git(place.path, "merge", "--abort");
  writeFileSync(join(place.path, "stashed.txt"), "stashed work\n");
  git(place.path, "stash", "push", "--quiet", "--include-untracked");
  commitWork(place.path, ".mcp.json", "{}\n");
  commitWork(place.path, "AGENTS.md", "Instruction written by the resolver.\n");
  const own = git(place.path, "rev-parse", "HEAD");
  git(place.path, "fetch", "--quiet", ws.path, `task/${other.id}`);
  git(place.path, "merge", "--quiet", "--strategy", "ours", "-m", "take in the other task", "FETCH_HEAD");
  const nested = join(place.path, "nested");
  mkdirSync(nested);
  git(nested, "init", "--quiet");
  const steps: Array<[refusal: string, repair: () => void]> = [
    [
      `the task branch tip contains commits of task/${other.id}, and the board carries a task's work itself — a child's by its merge back, a root's by its landing. ` +
        "Rebuild the merge with its recorded parents and only your own resolution commits, then call hand_conflict_to_human again.",
      () => git(place.path, "reset", "--quiet", "--hard", own),
    ],
    [
      `Put all work on ${branch} and close the merge before calling hand_conflict_to_human again.\n- stash@{0} holds work that ${branch} does not have`,
      () => git(place.path, "stash", "drop", "--quiet"),
    ],
    [
      `the task branch tip does not contain ${git(ws.path, "rev-parse", COUNTERPART)}, which the board recorded for the merge you resolve — finish the merge so that your tip contains both values, and commit, then call hand_conflict_to_human again`,
      () => {
        expect(() => git(place.path, "merge", "--quiet", RESOLVER_COUNTERPART_REF)).toThrow();
        writeFileSync(join(place.path, "conflict.txt"), "root version\nprotected version\n");
        git(place.path, "commit", "--quiet", "--all", "--no-edit");
      },
    ],
    [
      "take the change out of the task branch and commit, then call hand_conflict_to_human again. That change is put in by a human.\n- .mcp.json",
      () => {
        git(place.path, "rm", "--quiet", ".mcp.json");
        git(place.path, "commit", "--quiet", "-m", "take the settings out");
      },
    ],
    ["then call hand_conflict_to_human again\n- nested", () => {
      rmSync(nested, { recursive: true });
      writeFileSync(join(place.path, "uncommitted.txt"), "uncommitted work\n");
    }],
    ["Revert untrusted instruction changes before calling hand_conflict_to_human again: AGENTS.md.", () => {
      git(place.path, "rm", "--quiet", "AGENTS.md");
      git(place.path, "commit", "--quiet", "-m", "take the instruction out");
    }],
    [`The task checkout has uncommitted changes. Commit them on ${branch}, even if some conflict markers remain, then call hand_conflict_to_human again.\n- uncommitted.txt`, () => {}],
  ];

  for (const [refusal, repair] of steps) {
    expect(() => prepareConflictHandoff(db, resolver, place, base, "A human chooses the default.", NOW)).toThrow(refusal);
    expect(git(ws.path, "rev-parse", branch)).toBe(original);
    repair();
  }

  expect(written()).toEqual(before);
  expect(getTask(db, resolver.id)?.status).toBe("in_progress");
});

// 引き渡しは commit message の参照を検査しない(#5369)
it("引き渡しは、包まれていない GitHub の参照を持つ agent の commit も task/<id> に書き、書いた理由を conflict_handoff と記録する", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-handoff-reference");
  const { resolver, place } = await pickedResolver(db, ws, root);
  resolveAndCommit(place);
  git(place.path, ...AS_AGENT, "commit", "--quiet", "--no-verify", "--allow-empty", "-m", "Closes #12");
  const tip = git(place.path, "rev-parse", "HEAD");

  prepareConflictHandoff(db, resolver, place, await tempDir("tidepool-workbenches-"), "A human chooses the default.", NOW);

  expect(git(ws.path, "rev-parse", `task/${resolver.id}`)).toBe(tip);
  expect(latestEventOfTask(db, resolver.id, "ref_written")?.payload).toMatchObject({ ref: `refs/heads/task/${resolver.id}`, new: tip, reason: "conflict_handoff" });
});

it("託す記録の前に止まった作業台は新しい tip から開き直し、人間の commit があれば残す", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-handoff-reopen");
  const { resolver, place } = await pickedResolver(db, ws, root);
  const base = await tempDir("tidepool-workbenches-");
  const workbench = workbenchPath(base, { task: root.id }, `task/${resolver.id}`);
  const prepare = () => prepareConflictHandoff(db, resolver, place, base, "A human chooses the default.", NOW);
  resolveAndCommit(place);
  prepare();

  commitWork(place.path, "note.txt", "new resolver work\n");
  const updated = git(place.path, "rev-parse", "HEAD");
  prepare();

  expect(git(workbench, "rev-parse", "HEAD")).toBe(updated);
  commitWork(workbench, "human.txt", "work already done by a human\n");
  const human = git(workbench, "rev-parse", "HEAD");
  commitWork(place.path, "note.txt", "more resolver work\n");
  prepare()(EXECUTOR, NOW);
  expect(git(workbench, "rev-parse", "HEAD")).toBe(human);
});

it("merge back の解き手は記録された相手の task の commit を含む merge を託せる", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-handoff-merge-back");
  const target = `task/${root.id}`;
  const incoming = registerTask(db, { type: "work", parent_id: root.id, title: "incoming work", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  checkoutTaskBranch(db, ws, incoming.id, `${target}^`);
  commitWork(ws.path, "conflict.txt", "incoming changes\n");
  git(ws.path, "checkout", "main");
  completeOnTaskBranch(db, incoming, EXECUTOR, NOW);
  const counterpart = `refs/heads/task/${incoming.id}`;
  const registered = registerResolver(db, root, { mark: { target, counterpart }, conflicted: ["conflict.txt"], prNumber: null }, NOW)!;
  const resolver = pickupTask(db, registered, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, resolver);
  const base = await tempDir("tidepool-workbenches-");
  git(place.path, "add", "conflict.txt");
  git(place.path, "commit", "--quiet", "--no-edit");

  const question = prepareConflictHandoff(db, resolver, place, base, "A human chooses how to combine the two tasks.", NOW)(EXECUTOR, NOW);

  expect(question).toMatchObject({ status: "todo", parent_id: root.id });
  expect(git(ws.path, "merge-base", "--is-ancestor", counterpart, `task/${resolver.id}`)).toBe("");
});

/** done の根 D の子 C(`task/<D>` の1つ前から切り、`file` を変えて完了)と、(D, C) の merge back の解き手。`file` が conflict.txt なら D と conflict する。 */
async function mergeBackResolver(name: string, file = "conflict.txt", doneRoot: (name: string) => ReturnType<typeof conflictedRoot> = conflictedRoot) {
  const { db, ws, root } = await doneRoot(name);
  const target = `task/${root.id}`;
  const carried = registerTask(db, { type: "work", parent_id: root.id, title: "carried work", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  checkoutTaskBranch(db, ws, carried.id, `${target}^`);
  commitWork(ws.path, file, "carried version\n");
  git(ws.path, "checkout", "main");
  completeOnTaskBranch(db, carried, EXECUTOR, NOW);
  const counterpart = `refs/heads/task/${carried.id}`;
  const resolver = registerResolver(db, root, { mark: { target, counterpart }, conflicted: [file], prNumber: null }, NOW)!;
  // 盤面が名前の場所の ref を比べた基準 —— merge back と同じく、盤面はこの値で運ぶ(ADR 0359 決定2 / ADR 0370 決定1)
  await leaveBaseline(db, ws);
  return { db, ws, root, target, carried, counterpart, resolver };
}

// ADR 0492 決定2 / ADR 0482 決定6: merge back の解き手の checkout は書く先 task/<D> から作り、盤面が task/<C> との merge を始めて印を付ける
it("merge back の解き手の pickup は task/<D> と task/<C> の値を記録し、checkout に task/<C> との conflict の印つきの進行中の merge を置く", async () => {
  const { db, ws, target, counterpart, resolver } = await mergeBackResolver("merge-back-resolver-pickup");
  const values = { target: git(ws.path, "rev-parse", target), counterpart: git(ws.path, "rev-parse", counterpart) };

  const place = await prepareAtPickup(db, ws, pickupTask(db, resolver, "deckhand", NOW)!);

  expect(latestEventOfTask(db, resolver.id, "task_checkout_opened")?.payload.resolver_values).toEqual(values);
  expect(git(place.path, "rev-parse", "HEAD")).toBe(values.target);
  expect(git(place.path, "rev-parse", "MERGE_HEAD")).toBe(values.counterpart);
  // ADR 0560 決定1: 保護ブランチも別の名前で持つ —— 相手側の値と盤面が始める merge は変わらない
  expect(git(place.path, "for-each-ref", "--format=%(refname) %(objectname)", RESOLVER_COUNTERPART_REF, "refs/board/protected").split("\n")).toEqual([`${RESOLVER_COUNTERPART_REF} ${values.counterpart}`, `refs/board/protected ${git(ws.path, "rev-parse", COUNTERPART)}`]);
  expect(readFileSync(join(place.path, "conflict.txt"), "utf8")).toMatch(/^<<<<<<< HEAD\nroot version\n\|\|\|\|\|\|\| [0-9a-f]{12}\n=======\ncarried version\n>>>>>>> refs\/board\/counterpart\n$/);
});

// ADR 0492 決定2 / ADR 0482 決定6: pickup の時点で merge が clean なら、盤面が task/<C> を task/<D> へ運んで解き手を cancel する —— 保護ブランチは引かない
it("merge back の解き手の pickup の入口で merge が clean なら、盤面が task/<C> を task/<D> へ運び、保護ブランチを引かずに解き手を盤面の名義で cancel する", async () => {
  const { db, ws, target, counterpart, resolver } = await mergeBackResolver("merge-back-resolver-clean-at-pickup", "carried.txt");
  const [before, carried] = [git(ws.path, "rev-parse", target), git(ws.path, "rev-parse", counterpart)];
  const auth = { ensureToken: async () => { throw new Error("the board fetched"); }, env: () => process.env } as unknown as GitHubAuth;

  expect(await settleCleanResolverAtPickup(db, ws, resolver, auth, () => NOW)).toBe(true);

  const merged = git(ws.path, "rev-parse", target);
  expect(git(ws.path, "rev-parse", `${merged}^1`, `${merged}^2`)).toBe(`${before}\n${carried}`);
  expect(listEvents(db, resolver.id).find(({ kind }) => kind === "task_cancelled")).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_merged_cleanly: merged } });
});

// ADR 0359 決定2 / ADR 0370 決定1: pickup の入口の clean な merge も merge back と同じく盤面が比べた値で運ぶ —— 比べた後に task/<C> が外で動けば運ばない
it("merge back の解き手の pickup の入口は、盤面が比べた後に外で動いた task/<C> を運ばず、動いた ref として拒む", async () => {
  const { db, ws, target, counterpart, carried, resolver } = await mergeBackResolver("merge-back-resolver-moved-at-pickup", "carried.txt");
  const before = git(ws.path, "rev-parse", target);
  git(ws.path, "checkout", "--quiet", `task/${carried.id}`);
  commitWork(ws.path, "outside.txt", "written outside the board\n");
  git(ws.path, "checkout", "--quiet", "main");

  await expect(settleCleanResolverAtPickup(db, ws, resolver, undefined, () => NOW)).rejects.toThrow(`${counterpart} is ${git(ws.path, "rev-parse", counterpart)}, not`);

  expect(git(ws.path, "rev-parse", target)).toBe(before);
  expect(getTask(db, resolver.id)?.status).toBe("todo");
});

// ADR 0492 決定2 / ADR 0482 決定6: merge back の解き手の門は task/<C> から来た commit を「他の task の commit」と数えず、記録した2つの値を祖先に要求する
it("merge back の解き手の門は、task/<C> の commit を持つ解決を他の task の commit として拒まず、記録した task/<C> の値を持たない tip を拒む", async () => {
  const { db, ws, counterpart, resolver: registered } = await mergeBackResolver("merge-back-resolver-gate");
  const resolver = pickupTask(db, registered, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, resolver);
  const carried = git(ws.path, "rev-parse", counterpart);
  writeFileSync(join(place.path, "conflict.txt"), "root version\ncarried version\n");
  git(place.path, "commit", "--quiet", "--all", "--no-edit");

  const resolved = gate(db, resolver, place).tip;

  expect(git(ws.path, "rev-parse", `task/${resolver.id}`)).toBe(resolved);
  git(place.path, "reset", "--quiet", "--hard", "HEAD^1");
  commitWork(place.path, "conflict.txt", "root version only\n");
  expect(() => gate(db, resolver, place)).toThrow(`the task branch tip does not contain ${carried}, which the board recorded`);
  expect(git(ws.path, "rev-parse", `task/${resolver.id}`)).toBe(resolved);
});

// ADR 0492 決定5: task/<root> の受け手は1つ —— 同じ書く先への merge back の受け手が生きている間、根の追いつきの conflict は作業台へも倒れず解き手も立てずに待つ
it.each<[string, (name: string) => ReturnType<typeof conflictedRoot>, "retry" | "merge"]>([
  ["clean な追いつきも", (name) => cleanRoot(name), "merge"],
  ["`merge` の回答の中の conflict する追いつき(受ける手が無い)も", (name) => conflictedRoot(name), "merge"],
  ["`retry` の conflict する追いつき(根の解き手を立てる手)も", (name) => conflictedRoot(name), "retry"],
])("task/<root> への merge back の解き手が生きている間、%s task/<root> に書かず、根の解き手も作業台も立てずに待つ", async (_, doneRoot, answer) => {
  const { db, ws, root, target } = await mergeBackResolver(`root-resolver-waits-for-merge-back-${answer}-${doneRoot.length}`, "carried.txt", doneRoot);
  const base = await tempDir("tidepool-workbenches-");
  const before = git(ws.path, "rev-parse", target);
  const raise = answer === "retry" ? (conflicted: ConflictedPath[]) => raiseRootResolver(db, root, ws, conflicted, NOW) : undefined;

  const outcome = catchUpTaskBranch(db, ws, root.id, base, NOW, raise);

  expect(outcome).toBe("held");
  expect(listChildren(db, root.id).filter(({ id }) => resolverMarkOf(db, id)?.counterpart === COUNTERPART)).toEqual([]);
  expect(existsSync(workbenchPath(base, { task: root.id }, "origin/main"))).toBe(false);
  expect(git(ws.path, "rev-parse", target)).toBe(before);
});

// ADR 0503 決定2・3: 根の解き手が託した question も書く先を専有する
it.each<[string, (c: Awaited<ReturnType<typeof mergeBackResolver>>) => Promise<unknown>, string]>([
  [
    "merge back の解き手が託した作業台の question があれば、待つ",
    async ({ db, ws, resolver }) => {
      const picked = pickupTask(db, resolver, "deckhand", NOW)!;
      const place = await prepareAtPickup(db, ws, picked);
      git(place.path, "commit", "--quiet", "--all", "--no-edit");
      prepareConflictHandoff(db, picked, place, await tempDir("tidepool-workbenches-"), "A human chooses.", NOW)(EXECUTOR, NOW);
    },
    "held",
  ],
  [
    "根の解き手が託した作業台の question があれば、待つ",
    async ({ db, ws, root, resolver }) => {
      completeTask(db, resolver, WORK_COMPLETION, EXECUTOR, NOW, "worker");
      const { resolver: rootResolver, place } = await pickedResolver(db, ws, root);
      resolveAndCommit(place);
      prepareConflictHandoff(db, rootResolver, place, await tempDir("tidepool-workbenches-"), "A human chooses.", NOW)(EXECUTOR, NOW);
    },
    "held",
  ],
  [
    "根の解き手自身の merge back が倒れた作業台の question があれば、待つ",
    async ({ db, root, resolver }) => {
      completeTask(db, resolver, WORK_COMPLETION, EXECUTOR, NOW, "worker");
      const rootResolver = registerResolver(db, root, { mark: ROOT_MARK(root), conflicted: ["conflict.txt"], prNumber: null }, NOW)!;
      completeTask(db, rootResolver, WORK_COMPLETION, EXECUTOR, NOW, "worker");
      // setup: 収束が (task/<root>, task/<根の解き手>) の conflict に立てる作業台の question と同じ行
      const target = `task/${root.id}`;
      const carried = `task/${rootResolver.id}`;
      const title = `take in the merge of ${carried} into ${target}`;
      registerTask(
        db,
        {
          type: "question", title, purpose: "p", completion_criteria: "c", parent_id: root.id,
          question: [{ title, options: ["take in"], recommendation: "take in" }],
          question_kind: { kind: "merge_back_workbench", target, carried },
        },
        NOW, BOARD_ACTOR_ID, "board",
      );
    },
    "held",
  ],
])("追いつきの conflict の受け手: %s", async (name, receiver, expected) => {
  const c = await mergeBackResolver(`root-resolver-held-by-question-${name.length}`);
  await receiver(c);
  expect(listChildren(c.db, c.root.id).filter((task) => task.type === "question" && task.status === "todo")).toHaveLength(1);

  expect(raiseRootResolver(c.db, getTask(c.db, c.root.id)!, c.ws, [{ path: "conflict.txt", gitlink: false }], NOW)).toBe(expected);
});

it("託された途中の merge のままの回答は、印の残る path を名指して拒まれ、解決を commit するとその祖先ごと取り込んで印が外れる", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-handoff-intake");
  const { resolver, place } = await pickedResolver(db, ws, root);
  const base = await tempDir("tidepool-workbenches-");
  git(place.path, "add", "conflict.txt");
  git(place.path, "commit", "--quiet", "--no-edit");
  const partial = git(place.path, "rev-parse", "HEAD");
  const question = prepareConflictHandoff(db, resolver, place, base, "A human chooses the default.", NOW)(EXECUTOR, NOW);
  releaseWorkspace(db, place, getTask(db, resolver.id)!, NOW);
  const answer = () => submitAnswer({ db, landing: unusedLanding, workspace: ws, workspacesDir: base, pollNow: () => {} }, question, ["take in"], undefined, () => NOW, "webui");

  const target = `task/${root.id}`;
  const workbench = workbenchPath(base, { task: root.id }, `task/${resolver.id}`);
  await expect(answer()).rejects.toThrow(/conflict markers.*conflict\.txt/s);
  commitWork(workbench, "conflict.txt", "the human's decision\n");
  const human = git(workbench, "rev-parse", "HEAD");
  const publisher = await tempDir("tidepool-handoff-advance-");
  git(publisher, "clone", ws.repo!, ".");
  commitWork(publisher, "later.txt", "later change\n");
  git(publisher, "push", "origin", "main");
  git(ws.path, "fetch", "origin", "main");
  const before = git(ws.path, "rev-parse", target);
  expect(catchUpTaskBranch(db, ws, root.id, base, NOW)).toBe("held");
  expect(git(ws.path, "rev-parse", target)).toBe(before);
  expect(existsSync(workbenchPath(base, { task: root.id }, "origin/main"))).toBe(false);
  await answer();

  expect(getTask(db, question.id)?.status).toBe("done");
  expect(git(ws.path, "rev-parse", `${target}^2`)).toBe(human);
  expect(git(ws.path, "merge-base", "--is-ancestor", partial, target)).toBe("");
  expect(catchUpTaskBranch(db, ws, root.id, base, NOW)).toBe("caught up");
  expect(git(ws.path, "show", `${target}:later.txt`)).toBe("later change");
  expect(git(ws.path, "show", `${target}:conflict.txt`)).toBe("the human's decision");
  expect(liveCatchUpWorkbench(db, root.id, COUNTERPART)).toBeUndefined();
  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe("resolver");
});

it.each<[string, (checkout: string) => void, string]>([
  ["片側が改名した file の `<ラベル>:<path>` の印", () => {}, "<<<<<<< HEAD:renamed.txt"],
  ["`git checkout --conflict` で打ち直した ours / theirs の印", (checkout) => git(checkout, "checkout", "--quiet", "--conflict=diff3", "renamed.txt"), "<<<<<<< ours"],
])("託された merge に%sが残っていれば、そのままの回答は作業台にある path を名指して拒まれる", async (_, remake, marker) => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("resolver-handoff-marker-labels");
  const body = (line: string) => `${line}\n1\n2\n3\n4\n5\n6\n7\n8\n9\n`;
  const raised = conflictedResolver(db, ws, NOW, {
    base: { "original.txt": body("base") },
    ours: { "original.txt": undefined, "renamed.txt": body("ours") },
    theirs: { "original.txt": body("theirs") },
  });
  const resolver = pickupTask(db, raised, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, resolver);
  remake(place.path);
  resolveConflict(place);
  const base = await tempDir("tidepool-workbenches-");
  const question = prepareConflictHandoff(db, resolver, place, base, "A human chooses the line.", NOW)(EXECUTOR, NOW);
  const workbench = workbenchPath(base, { task: raised.parent_id! }, `task/${resolver.id}`);
  expect(readFileSync(join(workbench, "renamed.txt"), "utf8")).toContain(marker);

  await expect(submitAnswer({ db, landing: unusedLanding, workspace: ws, workspacesDir: base, pollNow: () => {} }, question, ["take in"], undefined, () => NOW, "webui")).rejects.toThrow(
    /conflict markers.*\n- renamed\.txt$/s,
  );
  expect(getTask(db, question.id)?.status).toBe("todo");
});

// ADR 0482 の Status 追記(#5541)
it("解き終えた merge を託された人間は、作業台に何も commit せずに take in と答えて取り込める", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-handoff-intake-resolved");
  const { resolver, place } = await pickedResolver(db, ws, root);
  const base = await tempDir("tidepool-workbenches-");
  resolveAndCommit(place);
  const handed = git(place.path, "rev-parse", "HEAD");
  const question = prepareConflictHandoff(db, resolver, place, base, "The merge is resolved.", NOW)(EXECUTOR, NOW);

  await submitAnswer({ db, landing: unusedLanding, workspace: ws, workspacesDir: base, pollNow: () => {} }, question, ["take in"], undefined, () => NOW, "webui");

  const target = `task/${root.id}`;
  expect(getTask(db, question.id)?.status).toBe("done");
  expect(git(ws.path, "merge-base", "--is-ancestor", handed, target)).toBe("");
  expect(git(ws.path, "show", `${target}:conflict.txt`)).toBe("root version\nprotected version");
});

it("取り込みの ref が進んだ後に記録が落ちても、答え直しで作業台の印が外れる", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-handoff-intake-retry");
  const { resolver, place } = await pickedResolver(db, ws, root);
  const base = await tempDir("tidepool-workbenches-");
  resolveAndCommit(place);
  const question = prepareConflictHandoff(db, resolver, place, base, "A human chooses the default.", NOW)(EXECUTOR, NOW);
  const workbench = workbenchPath(base, { task: root.id }, `task/${resolver.id}`);
  commitWork(workbench, "conflict.txt", "the human's decision\n");
  const human = git(workbench, "rev-parse", "HEAD");
  const answer = () => submitAnswer({ db, landing: unusedLanding, workspace: ws, workspacesDir: base, pollNow: () => {} }, question, ["take in"], undefined, () => NOW, "webui");
  const restoreWrite = failEventInsert(db, "workbench_taken_in");
  try {
    await expect(answer()).rejects.toThrow("workbench_taken_in write failed");
  } finally {
    restoreWrite();
  }
  expect(git(ws.path, "rev-parse", `task/${root.id}^2`)).toBe(human);
  expect(getTask(db, question.id)?.status).toBe("todo");

  await answer();

  expect(getTask(db, question.id)?.status).toBe("done");
  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe("resolver");
});

it("託した後の書き込みは解放で取り置かれ、作業台に託した tip は進まない", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-handoff-after-write");
  const { resolver, place } = await pickedResolver(db, ws, root);
  const base = await tempDir("tidepool-workbenches-");
  resolveAndCommit(place);
  const handed = git(place.path, "rev-parse", "HEAD");
  prepareConflictHandoff(db, resolver, place, base, "The default needs a decision.", NOW)(EXECUTOR, NOW);
  commitWork(place.path, "late.txt", "unexpected additional work\n");
  const late = git(place.path, "rev-parse", "HEAD");

  releaseWorkspace(db, place, getTask(db, resolver.id)!, NOW);

  expect(git(ws.path, "rev-parse", `task/${resolver.id}`)).toBe(handed);
  expect(latestEventOfTask(db, resolver.id, "task_checkout_beyond_branch_kept")?.payload.items).toContainEqual(expect.objectContaining({ sha: late }));
});

it("盤面が人間の回答なしに根へ解き手を登録する —— 名義は盤面、印は書く先と相手側、assignee は根の担い手、question は立てない", async () => {
  const { db, root } = await conflictedRoot("resolver-registration");

  const resolver = registerResolver(db, root, { mark: { target: `task/${root.id}`, counterpart: COUNTERPART }, conflicted: ["conflict.txt", "lib/b.ts"], prNumber: 7 }, NOW)!;

  expect(resolver).toMatchObject({ type: "work", parent_id: root.id, assignee: EXECUTOR });
  expect(resolverMarkOf(db, resolver.id)).toEqual({ target: `task/${root.id}`, counterpart: COUNTERPART });
  expect(listEvents(db, resolver.id).find(({ kind }) => kind === "task_registered")?.actor_id).toBe(BOARD_ACTOR_ID);
  expect(listChildren(db, root.id).filter(({ type }) => type === "question")).toEqual([]);
  const text = `${resolver.title}\n${resolver.purpose}\n${resolver.completion_criteria}`;
  for (const element of [`task/${root.id}`, '"root"', "PR #7", "conflict.txt, lib/b.ts", "origin/main", "zdiff3", "Resolve the in-progress merge and commit it."]) {
    expect(text).toContain(element);
  }
  expect(text).toContain("use hand_conflict_to_human with your analysis");
});

it("解き手の pickup は書く先と相手側の値を記録し、checkout に相手側の閉包と conflict の印(zdiff3)つきの進行中の merge を置く", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-pickup");
  const values = { target: git(ws.path, "rev-parse", `task/${root.id}`), counterpart: git(ws.path, "rev-parse", COUNTERPART) };

  const { resolver, place } = await pickedResolver(db, ws, root);

  expect(latestEventOfTask(db, resolver.id, "task_checkout_opened")?.payload.resolver_values).toEqual(values);
  expect(git(place.path, "rev-parse", "HEAD")).toBe(values.target);
  expect(git(place.path, "rev-parse", "MERGE_HEAD")).toBe(values.counterpart);
  const marked = readFileSync(join(place.path, "conflict.txt"), "utf8");
  expect(marked).toMatch(/^<<<<<<< HEAD\nroot version\n\|\|\|\|\|\|\| [0-9a-f]{12}\n=======\nprotected version\n>>>>>>> refs\/board\/counterpart\n$/);
  // 始点は checkout の印つきの merge と同じ内容 —— 解き手が読む差分は解決だけになる
  expect(git(place.path, "show", `${TASK_DIFF_START_REF}:conflict.txt`)).toBe(marked.trimEnd());
});

it("解き手の門は始点を記録した2つの値の機械的な merge に置き、保護ブランチ側の人間しか書けない path と gitlink で拒まない", async () => {
  const source = await submoduleSource("resolver-gate-gitlink-source");
  const { db, ws, root } = await conflictedRoot("resolver-gate-protected-side", (publisher) => {
    commitWork(publisher, ".mcp.json", "{}\n");
    addSubmodule(publisher, source);
    git(publisher, "commit", "--quiet", "-m", "add the library as a submodule");
  });
  const { resolver, place } = await pickedResolver(db, ws, root);
  resolveAndCommit(place);

  // 盤面が始めた merge と書いた ref(相手側・始点)は、commit した後にブランチ外の作業として当たらない —— 当たれば門が拒む
  const { tip, judged } = gate(db, resolver, place);

  const start = git(place.path, "rev-parse", TASK_DIFF_START_REF);
  expect(taskDiff(db, ws, getTask(db, resolver.id)!, () => NOW, tip).start).toBe(start);
  expect(judged.base).toBe(start);
});

it("解き手の門は、記録した相手側の値を祖先に持たない tip を拒む", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-gate-ancestry");
  const { resolver, place } = await pickedResolver(db, ws, root);
  const counterpart = git(ws.path, "rev-parse", COUNTERPART);
  git(place.path, "merge", "--abort");
  commitWork(place.path, "conflict.txt", "root version only\n");

  expect(() => gate(db, resolver, place)).toThrow(`the task branch tip does not contain ${counterpart}, which the board recorded`);
});

it("完了した解き手を読む review の checkout も、同じ始点(記録した2つの値の機械的な merge)を持つ", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-review-start");
  const { resolver, place } = await pickedResolver(db, ws, root);
  resolveAndCommit(place);
  const start = git(place.path, "rev-parse", TASK_DIFF_START_REF);
  completeAtGate(db, resolver, gate(db, resolver, place).tip, NOW);
  const review = registerTask(db, { type: "review", parent_id: resolver.id, title: "review the resolution", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);

  const reviewPlace = await prepareAtPickup(db, ws, pickupTask(db, review, "deckhand", NOW)!);

  expect(latestEventOfTask(db, review.id, "task_checkout_opened")?.payload.task_diff).toEqual({ task: resolver.id, start, merge: true });
  expect(git(reviewPlace.path, "rev-parse", TASK_DIFF_START_REF)).toBe(start);
});

// ADR 0482 決定8: 門の tip から述語の入力を読む手 —— 述語そのものの場合分けは tests/resolution-review.test.ts
it("門は、両側を並べた解決には review が要らないと判じ、同じ解決でも file の mode を変えれば要ると判じる", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-review-mode");
  const { resolver, place } = await pickedResolver(db, ws, root);
  resolveAndCommit(place);
  expect(resolutionNeedsReview(db, ws, resolver.id, gate(db, resolver, place).judged)).toBe(false);

  git(place.path, "update-index", "--chmod=+x", "conflict.txt");
  git(place.path, "commit", "--quiet", "-m", "make the resolved file executable");

  expect(resolutionNeedsReview(db, ws, resolver.id, gate(db, resolver, place).judged)).toBe(true);
});

it("門は、UTF-8 で読めない byte の行を片側の2つに揃えた解決を判じずに review が要ると判じる", async () => {
  const latin1 = (text: string) => Buffer.from(text, "latin1");
  const { db, ws, root } = await conflictedRoot("resolver-review-latin1", undefined, "conflict.txt", [latin1('name = "Jos\xe9"\n'), latin1('name = "Jos\xe8"\n')]);
  const { resolver, place } = await pickedResolver(db, ws, root);
  writeFileSync(join(place.path, "conflict.txt"), latin1('name = "Jos\xe9"\nname = "Jos\xe9"\n'));
  git(place.path, "add", "-A");
  git(place.path, "commit", "--quiet", "--no-edit");

  expect(resolutionNeedsReview(db, ws, resolver.id, gate(db, resolver, place).judged)).toBe(true);
});

const ROOT_MARK = (root: Task) => ({ target: `task/${root.id}`, counterpart: COUNTERPART });

it("解き手の分解の拒否は worker の出口に掛かり、人間の分解には掛からない", () => {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const owner = registerTask(db, { type: "work", title: "owner", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const resolver = registerResolver(db, owner, { mark: ROOT_MARK(owner), conflicted: ["a.txt"], prNumber: null }, NOW)!;
  const split = { reason: "separate review", children: [{ title: "check the alternatives", purpose: "p", completion_criteria: "c" }] };

  expect(() => decomposeTask(db, resolver, split, EXECUTOR, NOW, undefined, undefined, "worker", {})).toThrow(/hand_conflict_to_human/);
  expect(humanDecomposeTask(db, resolver, split, NOW, "webui", {})).toMatchObject([{ title: "check the alternatives", parent_id: resolver.id }]);
});

// ADR 0492 決定3: 解き手は付帯子でない独自の種類の子 —— 決着済みの持ち主にはその着地を待たせ、付帯子の数には入らない
it("決着済みの根の着地は、未決着の解き手を付帯子でなく書く先の生きている受け手として待ち、解き手が決着すれば待たない", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-landing-gate");
  const { resolver, place } = await pickedResolver(db, ws, root);

  expect(landingBlock(db, root.id)).toEqual({ kind: "live_receivers", count: 1 });

  resolveAndCommit(place);
  completeAtGate(db, resolver, gate(db, resolver, place).tip, NOW);
  expect(landingBlock(db, root.id)).toBeNull();
});

it("未決着の持ち主は、未決着の解き手がいる間 blocked で完了できず、持ち主の cancel で解き手も倒れる", async () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const owner = registerTask(db, { type: "work", title: "owner", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const resolver = registerResolver(db, owner, { mark: ROOT_MARK(owner), conflicted: ["a.txt"], prNumber: null }, NOW)!;

  expect(hasUnfinishedChildren(db, owner.id)).toBe(true);
  // 共有の blocked 述語の行の側: 解き手の行は塞いでいる持ち主を名指す
  expect(questionBlocking(db, resolver.id)).toBe(owner.id);
  expect(() => completeTask(db, getTask(db, owner.id)!, WORK_COMPLETION, "kani", NOW, "worker")).toThrow("a task with unfinished children cannot complete");

  cancelTaskDirectly(db, getTask(db, owner.id)!, null, NOW, {}, "webui");
  expect(getTask(db, resolver.id)?.status).toBe("cancelled");
});


// 観測の固定(ADR 0481 との関係は未決): 完了せずに終わった解き手の解放は、盤面が始めた merge を「ブランチ外の作業」として取り置き、question を立てる
it("完了せずに終わった解き手の解放は、進行中の merge をブランチ外の作業として取り置き、task/<id> を動かさずに question を立てる", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-release-unfinished");
  const { resolver, place } = await pickedResolver(db, ws, root);
  const before = git(ws.path, "rev-parse", `task/${resolver.id}`);

  releaseWorkspace(db, place, getTask(db, resolver.id)!, NOW);

  expect(git(ws.path, "rev-parse", `task/${resolver.id}`)).toBe(before);
  const [kept] = listChildren(db, resolver.id).filter(({ type }) => type === "question");
  expect(kept?.purpose).toContain("a `git merge` is in progress");
});

// ADR 0481 決定5: 取り置きの question は経路を問わず立つ —— 外の変化の観測で盤面が cancel した解き手の解放も同じ(今の挙動の釘。ADR 0482 決定4・5 は
// 取り置きについて言わない)
it("外の変化の観測で盤面が cancel した解き手の解放も、進行中の merge をブランチ外の作業として取り置き、取り置きの question を立てる", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-release-observed-cancel");
  const { resolver, place } = await pickedResolver(db, ws, root);
  const before = git(ws.path, "rev-parse", `task/${resolver.id}`);
  // watchdog が session を止める手の中の cancel(`cancelResolverStoppingSession`)と同じ形
  cancelResolverByBoard(db, resolver.id, { resolver_observed: "pr_head_moved" }, NOW, resolver.id);

  releaseWorkspace(db, place, getTask(db, resolver.id)!, NOW);

  expect(git(ws.path, "rev-parse", `task/${resolver.id}`)).toBe(before);
  const kept = latestEventOfTask(db, resolver.id, "task_checkout_beyond_branch_kept")?.payload;
  expect(kept?.items).toEqual([expect.objectContaining({ operation: "merge" })]);
  expect(kept?.refs.length).toBeGreaterThan(0);
  expect(listChildren(db, resolver.id).filter(({ type }) => type === "question").map(({ title }) => title)).toEqual([`work kept beyond the task branch of task ${resolver.id}`]);
});

it("人間が実装した根の追いつきの conflict は、解き手でなく作業台が受ける", async () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("resolver-human-implemented-root");
  const agentRoot = registerTask(db, { type: "work", title: "agent root", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const humanRoot = registerTask(db, { type: "work", title: "human root", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  completeTask(db, agentRoot, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  completeTask(db, humanRoot, WORK_COMPLETION, HUMAN_WEBUI[0], NOW, "webui");
  const conflicted = [{ path: "conflict.txt", gitlink: false }];

  expect(raiseRootResolver(db, getTask(db, agentRoot.id)!, ws, conflicted, NOW)).toBe("resolver raised");
  expect(raiseRootResolver(db, getTask(db, humanRoot.id)!, ws, conflicted, NOW)).toBe("workbench");
});

function localLandingQuestion() {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const root = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  completeTask(db, root, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  const done = getTask(db, root.id)!;
  registerLocalMergeQuestion(db, done, "land it?", NOW, "a".repeat(40));
  const mark = { target: `task/${root.id}`, counterpart: "refs/heads/main" };
  const raise = () => registerResolver(db, done, { mark, conflicted: ["conflict.txt"], prNumber: null }, NOW)!;
  return { db, root: done, mark, raise };
}

it("local 着地を問うだけでは task/<root> を専有せず最初の conflict は解き手が受ける", () => {
  const { db, root, mark } = localLandingQuestion();

  expect(nextCatchUpReceiver(db, root.id, mark.counterpart)).toBe("resolver");
});

it("spawn の前に盤面が止めて cancel した解き手の後始末は never-ran に読まれる(issue #2789)", () => {
  const { db, raise } = localLandingQuestion();
  const resolver = pickupTask(db, raise(), EXECUTOR, NOW)!;
  const stopSession = (_: string, recordStop: () => void) => {
    recordStop();
    return undefined;
  };
  stopRunningTaskByBoard(db, stopSession, resolver.id, NOW, () => cancelResolverByBoard(db, resolver.id, { resolver_observed: "pr_head_moved" }, NOW, resolver.id));

  expect(getTask(db, resolver.id)?.status).toBe("cancelled");
  expect(sessionInTeardown(db)?.settlement).toBe("never_ran");
});

it("local 着地の同じ question では pickup の clean な merge も2本の上限に数える", () => {
  const { db, root, mark, raise } = localLandingQuestion();
  cancelResolverByBoard(db, raise().id, { resolver_merged_cleanly: "c".repeat(40) }, NOW);
  completeTask(db, raise(), WORK_COMPLETION, EXECUTOR, NOW, "worker");

  expect(nextCatchUpReceiver(db, root.id, mark.counterpart)).toBe("workbench");
});

it("local 着地の同じ question で解き手が倒れたら merge の答え直しは作業台が受ける", () => {
  const { db, root, mark, raise } = localLandingQuestion();
  cancelTaskDirectly(db, raise(), null, NOW, {}, "webui");

  expect(nextCatchUpReceiver(db, root.id, mark.counterpart)).toBe("workbench");
});

it("local 着地で解き手が倒れても hold の後に内容が変わって問い直せば解き手が受ける", () => {
  const { db, root, mark, raise } = localLandingQuestion();
  cancelTaskDirectly(db, raise(), null, NOW, {}, "webui");
  const [question] = openLocalMergeQuestionIds(db, root.id);
  answerQuestion(db, getTask(db, question!)!, ["hold"], NOW, undefined, undefined, undefined, "webui");
  registerLocalMergeQuestion(db, root, "land changed content?", NOW, "b".repeat(40));

  expect(nextCatchUpReceiver(db, root.id, mark.counterpart)).toBe("resolver");
});

it("追いつきの作業台が開いている根の次の受け手は作業台で、他の根は解き手のまま", () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const [marked, other] = ["marked root", "other root"].map((title) => registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI));
  for (const root of [marked!, other!]) completeTask(db, root, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  registerPrPromotionFailureQuestion(db, getTask(db, marked!.id)!, "the catch-up conflicted", NOW, undefined, null, false, COUNTERPART);

  expect(nextCatchUpReceiver(db, marked!.id, COUNTERPART)).toBe("workbench");
  expect(nextCatchUpReceiver(db, other!.id, COUNTERPART)).toBe("resolver");
});

/** 保護ブランチ側が root と別の file だけを変えた根 —— 書く先と相手側の merge は clean。 */
const cleanRoot = (name: string) =>
  conflictedRoot(name, (publisher) => {
    git(publisher, "reset", "--quiet", "--hard", "HEAD~1");
    commitWork(publisher, "protected.txt", "protected\n");
  });

it.each([false, true])("追いつきで保護ブランチを含むと確かめれば区切りが閉じる(解決が帰った後: %s)", async (resolved) => {
  const { db, ws, root } = resolved ? await conflictedRoot("resolver-returned") : await cleanRoot("resolver-caught-up");
  const base = await tempDir("tidepool-workbenches-");
  const raise = (conflicted: ConflictedPath[]) => raiseRootResolver(db, root, ws, conflicted, NOW);
  const catchUp = () => catchUpTaskBranch(db, ws, root.id, base, NOW, raise);
  if (resolved) {
    const { resolver, place } = await pickedResolver(db, ws, root);
    resolveAndCommit(place);
    const done = completeAtGate(db, resolver, gate(db, resolver, place).tip, NOW, "worker");
    releaseWorkspace(db, place, done, NOW, true, undefined, undefined, true);
    deliverMergeBacksNow(db, ws, NOW);
  } else {
    const resolver = registerResolver(db, root, { mark: ROOT_MARK(root), conflicted: ["conflict.txt"], prNumber: 1 }, NOW)!;
    completeTask(db, resolver, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  }

  expect(catchUp()).toBe("caught up");
  const publisher = await tempDir("tidepool-protected-next-");
  git(publisher, "clone", ws.repo!, ".");
  commitWork(publisher, "conflict.txt", "another protected change\n");
  git(publisher, "push", "origin", "main");
  git(ws.path, "fetch", "origin", "main");
  expect(catchUp()).toBe("resolver raised");
  const next = listChildren(db, root.id).find(({ id, status }) => status === "todo" && resolverMarkOf(db, id))!;
  completeTask(db, next, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  expect(catchUp()).toBe("resolver raised");
});

// ADR 0482 決定4・6: pickup の時点で merge が clean なら、盤面が書く先を進めて解き手を盤面の名義で cancel する —— session は始まらない
it("pickup の入口で書く先と相手側の merge が clean なら、盤面がその merge で task/<root> を進め、解き手を拾わずに盤面の名義で cancel する", async () => {
  const { db, ws, root } = await cleanRoot("resolver-clean-at-pickup");
  const resolver = registerResolver(db, root, { mark: ROOT_MARK(root), conflicted: ["conflict.txt"], prNumber: null }, NOW)!;
  const [target, counterpart] = [git(ws.path, "rev-parse", `task/${root.id}`), git(ws.path, "rev-parse", COUNTERPART)];

  expect(await settleCleanResolverAtPickup(db, ws, resolver, undefined, () => NOW)).toBe(true);

  const merged = git(ws.path, "rev-parse", `task/${root.id}`);
  expect(git(ws.path, "rev-parse", `${merged}^1`, `${merged}^2`)).toBe(`${target}\n${counterpart}`);
  expect(getTask(db, resolver.id)?.status).toBe("cancelled");
  const events = listEvents(db, resolver.id);
  expect(events.filter(({ kind }) => kind === "task_picked_up" || kind === "task_checkout_opened")).toEqual([]);
  expect(events.find(({ kind }) => kind === "task_cancelled")).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { kind: "task_cancelled", resolver_merged_cleanly: merged } });
  // ADR 0503 決定5: clean な pickup の後は新しい区切りに2本立てられる
  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe("resolver");
  const second = registerResolver(db, root, { mark: ROOT_MARK(root), conflicted: ["conflict.txt"], prNumber: null }, NOW)!;
  completeTask(db, second, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe("resolver");
});

it("pickup の入口で merge が conflict すれば、盤面は何も書かず解き手は今どおり拾われる", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-conflict-at-pickup");
  const resolver = registerResolver(db, root, { mark: ROOT_MARK(root), conflicted: ["conflict.txt"], prNumber: null }, NOW)!;
  const target = git(ws.path, "rev-parse", `task/${root.id}`);

  expect(await settleCleanResolverAtPickup(db, ws, resolver, undefined, () => NOW)).toBe(false);

  expect(git(ws.path, "rev-parse", `task/${root.id}`)).toBe(target);
  expect(getTask(db, resolver.id)?.status).toBe("todo");
});

// ADR 0482 決定5: 数え直すのは保護ブランチを運ぶ追いつきの作業台(か `merge` 回答)の取り込みだけ —— 子のブランチを運んだ取り込みは倒れた解き手を消さない
it.each([
  ["子のブランチを運んだものなら、次の受け手は作業台のまま", "refs/heads/task/child", "workbench"],
  ["保護ブランチを運んだものなら、次の受け手は解き手に戻る", COUNTERPART, "resolver"],
] as const)("倒れた解き手の後の task/<root> への取り込みが%s", (_, carried, expected) => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const root = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  completeTask(db, root, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  cancelTaskDirectly(db, registerResolver(db, getTask(db, root.id)!, { mark: ROOT_MARK(root), conflicted: ["conflict.txt"], prNumber: null }, NOW)!, null, NOW, {}, "webui");

  appendEvent(db, {
    taskId: null,
    actorId: HUMAN_ACTOR_ID,
    origin: "webui",
    payload: { kind: "workbench_taken_in", workspace: "w", target: `refs/heads/task/${root.id}`, tip: "a".repeat(40), commit: "b".repeat(40), entry: "promotion_retry", carried },
    at: NOW,
  });

  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe(expected);
});

// ADR 0482 決定4・5: 外の変化を観測した盤面の cancel は人間の判断の cancel と区別され、作業台へ倒れる理由に数えない
it("外の変化を観測して盤面が cancel した解き手は、根の history に人間の判断の一跳びを持たず、次の受け手を作業台にしない", () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const root = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  completeTask(db, root, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  const resolver = registerResolver(db, getTask(db, root.id)!, { mark: ROOT_MARK(root), conflicted: ["conflict.txt"], prNumber: 1 }, NOW)!;

  cancelResolverByBoard(db, resolver.id, { resolver_observed: "pr_head_moved" }, NOW);

  const child = taskHistoryRows(db, root.id).flatMap(({ entry }) => ("child_outside_the_decomposition" in entry ? [entry.child_outside_the_decomposition] : []));
  const cancelled = child.find(({ id }) => id === resolver.id);
  expect(cancelled?.status).toBe("cancelled");
  expect(cancelled).not.toHaveProperty("origin_question");
  expect(cancelled).not.toHaveProperty("origin_direct_cancel");
  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe("resolver");
});

// ADR 0482 決定5: 印は外の観測でも外れ、その後に起きる conflict にはまた解き手を立てる —— 観測で閉じた作業台の question から数え直す
it("倒れた解き手で作業台を開いた根は、作業台の question が外の観測で閉じれば、次の受け手が解き手に戻る", () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const root = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  completeTask(db, root, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  cancelTaskDirectly(db, registerResolver(db, getTask(db, root.id)!, { mark: ROOT_MARK(root), conflicted: ["conflict.txt"], prNumber: 1 }, NOW)!, null, NOW, {}, "webui");
  registerPrPromotionFailureQuestion(db, getTask(db, root.id)!, "main does not merge cleanly", NOW, undefined, null, false, COUNTERPART);
  const [workbench] = openPrPromotionQuestionIds(db, root.id);
  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe("workbench");

  settleQuestionAsObserved(db, workbench!, { kind: "conflict_settled_outside_observed", observed: "pr_head_moved" }, NOW);

  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe("resolver");
});

// ADR 0503 決定2: `task/<root>` を専有するのは追いつきの作業台の question だけ —— 根に開いているほかの昇格の失敗(push の失敗など)は次の受け手を変えない
it("追いつきの作業台が閉じた後の push 失敗は書く先を専有しない", () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const root = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  completeTask(db, root, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  registerPrPromotionFailureQuestion(db, getTask(db, root.id)!, "main does not merge cleanly", NOW, undefined, null, false, COUNTERPART);
  const [workbench] = openPrPromotionQuestionIds(db, root.id);
  settleQuestionAsObserved(db, workbench!, { kind: "pr_promotion_observed" }, NOW);

  registerPrPromotionFailureQuestion(db, getTask(db, root.id)!, "push failed", NOW);

  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe("resolver");
  expect(liveCatchUpWorkbench(db, root.id, COUNTERPART)).toBeUndefined();
});

it("merge back の作業台の question が立てば、その組の倒れた解き手を次に持ち越さない", () => {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const owner = registerTask(db, { type: "work", title: "owner", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const target = `task/${owner.id}`;
  const carried = "task/child";
  const mark = { target, counterpart: `refs/heads/${carried}` };
  const resolver = registerResolver(db, owner, { mark, conflicted: ["work.txt"], prNumber: null }, NOW)!;
  cancelTaskDirectly(db, resolver, null, NOW, {}, "webui");
  registerTask(db, {
    type: "question", parent_id: owner.id, title: "merge back", purpose: "p", completion_criteria: "c",
    question: [{ title: "merge back", options: ["take in"], recommendation: "take in" }],
    question_kind: { kind: "merge_back_workbench", target, carried },
  }, NOW, BOARD_ACTOR_ID, "board");

  expect(mergeBackNeedsWorkbench(db, target, carried, COUNTERPART)).toBe(false);
});

it("依存の配達で保護ブランチの作業台を問うときだけ、その組の解き手の区切りを閉じる", () => {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const owner = registerTask(db, { type: "work", title: "owner", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const mark = ROOT_MARK(owner);
  const resolver = registerResolver(db, owner, { mark, conflicted: ["work.txt"], prNumber: null }, NOW)!;
  cancelTaskDirectly(db, resolver, null, NOW, {}, "webui");
  const ask = (carried: string) => registerTask(db, {
    type: "question", parent_id: owner.id, title: "merge back", purpose: "p", completion_criteria: "c",
    question: [{ title: "merge back", options: ["take in"], recommendation: "take in" }],
    question_kind: { kind: "merge_back_workbench", target: mark.target, carried },
  }, NOW, BOARD_ACTOR_ID, "board");

  const other = ask("task/child");
  settleQuestionAsObserved(db, other.id, null, NOW);
  expect(nextCatchUpReceiver(db, owner.id, COUNTERPART)).toBe("workbench");

  const question = ask("origin/main");
  expect(resolverRaisedInPeriod(db, owner.id, COUNTERPART)).toBe(false);
  settleQuestionAsObserved(db, question.id, null, NOW);
  expect(nextCatchUpReceiver(db, owner.id, COUNTERPART)).toBe("resolver");
});

it("保護ブランチを含むと確かめずに PR へ push しても、根の区切りは続く", () => {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const root = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  completeTask(db, root, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  const resolver = registerResolver(db, getTask(db, root.id)!, { mark: ROOT_MARK(root), conflicted: ["conflict.txt"], prNumber: 1 }, NOW)!;
  cancelTaskDirectly(db, resolver, null, NOW, {}, "webui");
  appendEvent(db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_branch_pushed", pr_number: 1, sha: "a".repeat(40) }, at: NOW });

  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe("workbench");
});

it("人間が cancel した解き手は区切りの最後なら作業台へ倒す(盤面の cancel との違い)", async () => {
  const { db, root } = await conflictedRoot("resolver-human-cancel-falls");
  const resolver = registerResolver(db, root, { mark: ROOT_MARK(root), conflicted: ["conflict.txt"], prNumber: null }, NOW)!;

  cancelTaskDirectly(db, resolver, null, NOW, {}, "webui");

  expect(nextCatchUpReceiver(db, root.id, COUNTERPART)).toBe("workbench");
});

it("conflict した path は引用されずに解き手へ渡る(英数字でない名前も)", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-non-ascii-path", undefined, "解き手.txt");
  let named: ConflictedPath[] = [];

  const outcome = catchUpTaskBranch(db, ws, root.id, await tempDir("tidepool-workbenches-"), NOW, (conflicted) => {
    named = conflicted;
    return "resolver raised";
  });

  expect(outcome).toBe("resolver raised");
  expect(named).toEqual([{ path: "解き手.txt", gitlink: false }]);
});

/** purely-local の done の根 —— `task/<root>` は `conflict.txt` を変え、保護ブランチ `main` は盤面の口を通して `protectedFile` を変えた
 *  (既定は同じ file の同じ行で conflict する)。 */
async function localConflictedRoot(name: string, protectedFile = "conflict.txt", targetFile = "conflict.txt") {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace(name);
  const root = registerTask(db, { type: "work", title: "root", purpose: "ship the root change", completion_criteria: "landed" }, NOW, ...HUMAN_WEBUI);
  checkoutTaskBranch(db, ws, root.id);
  commitWork(ws.path, targetFile, "root version\n");
  git(ws.path, "checkout", "main");
  completeOnTaskBranch(db, root, EXECUTOR, NOW);
  settleReviews(db, NOW);
  const scratch = await tempDir("tidepool-protected-side-");
  git(scratch, "clone", "--quiet", ws.path, ".");
  commitWork(scratch, protectedFile, "protected version\n");
  git(ws.path, "fetch", "--quiet", scratch, "main");
  const moved = git(ws.path, "rev-parse", "FETCH_HEAD");
  boardRefWriter(db, ws, SETUP_REF_WRITE)("refs/heads/main", moved, () => git(ws.path, "update-ref", "refs/heads/main", moved));
  git(ws.path, "read-tree", "-u", "--reset", "HEAD");
  const resolverOf = () => listChildren(db, root.id).find(({ id }) => resolverMarkOf(db, id) !== undefined)!;
  return { db, ws, root: getTask(db, root.id)!, resolverOf };
}

// ADR 0492 決定5: task/<root> を merge back の受け手が専有している間の根の側の回答は、書かずにその受け手を待つと言って拒まれる(文はここで1回だけ言う)
it("task/<root> への merge back の解き手が生きている間のローカル着地の conflict は、根の解き手も作業台も立てず、受け手を待つと言って回答を拒む", async () => {
  const { db, ws, root } = await localConflictedRoot("resolver-local-landing-held");
  await leaveBaseline(db, ws);
  registerResolver(db, root, { mark: { target: `task/${root.id}`, counterpart: "refs/heads/task/carried" }, conflicted: ["conflict.txt"], prNumber: null }, NOW);
  const main = git(ws.path, "rev-parse", "refs/heads/main");

  expect(() => mergeTaskToProtected(db, ws, root.id, CLEAN_LANDING_INTAKE, (conflicted) => raiseRootResolver(db, root, ws, conflicted, NOW))).toThrow(
    `task/${root.id} is held by the receiver of a merge back into it — a conflict resolver or a workbench question — so the board did not land it on 'main'; ` +
      "this answer is refused. Answer `merge` again once that receiver has finished. A conflict resolver is ",
  );

  expect(git(ws.path, "rev-parse", "refs/heads/main")).toBe(main);
  expect(listChildren(db, root.id).filter(({ id }) => resolverMarkOf(db, id)?.counterpart === "refs/heads/main")).toEqual([]);
});

it("ローカルの託された AGENTS.md の conflict は人間が作業台で解いて取り込める", async () => {
  const { db, ws, root, resolverOf } = await localConflictedRoot("resolver-handoff-instructions", "AGENTS.md", "AGENTS.md");
  const base = await tempDir("tidepool-workbenches-");
  expect(raiseRootResolver(db, root, ws, [{ path: "AGENTS.md", gitlink: false }], NOW)).toBe("resolver raised");
  const resolver = pickupTask(db, resolverOf(), "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, resolver);
  git(place.path, "add", "AGENTS.md");
  git(place.path, "commit", "--quiet", "--no-edit");
  const question = prepareConflictHandoff(db, resolver, place, base, "A human must decide the instruction.", NOW)(EXECUTOR, NOW);
  const workbench = workbenchPath(base, { task: root.id }, `task/${resolver.id}`);
  commitWork(workbench, "AGENTS.md", "Instruction written by the human.\n");

  await submitAnswer({ db, landing: unusedLanding, workspace: ws, workspacesDir: base, pollNow: () => {} }, question, ["take in"], undefined, () => NOW, "webui");

  expect(git(ws.path, "show", `task/${root.id}:AGENTS.md`)).toBe("Instruction written by the human.");
});

// ADR 0482 決定10: purely-local の根の解き手の相手側は保護ブランチそのもの(`refs/heads/<protected>`)
it("purely-local の根の解き手は相手側を refs/heads/main にし、その pickup の checkout に conflict の印(zdiff3)つきの進行中の merge を置く", async () => {
  const { db, ws, root, resolverOf } = await localConflictedRoot("resolver-pickup-purely-local");
  expect(raiseRootResolver(db, root, ws, [{ path: "conflict.txt", gitlink: false }], NOW)).toBe("resolver raised");
  expect(resolverMarkOf(db, resolverOf().id)).toEqual({ target: `task/${root.id}`, counterpart: "refs/heads/main" });

  const place = await prepareAtPickup(db, ws, pickupTask(db, resolverOf(), "deckhand", NOW)!);

  expect(git(place.path, "rev-parse", "HEAD")).toBe(git(ws.path, "rev-parse", `task/${root.id}`));
  expect(git(place.path, "rev-parse", "MERGE_HEAD")).toBe(git(ws.path, "rev-parse", "refs/heads/main"));
  expect(readFileSync(join(place.path, "conflict.txt"), "utf8")).toMatch(/^<<<<<<< HEAD\nroot version\n\|\|\|\|\|\|\| [0-9a-f]{12}\n=======\nprotected version\n>>>>>>> refs\/board\/counterpart\n$/);
});

it("purely-local の根で pickup の入口の merge が clean なら、盤面が task/<root> を進めて解き手を盤面の名義で cancel し、保護ブランチは動かさない", async () => {
  const { db, ws, root, resolverOf } = await localConflictedRoot("resolver-clean-at-pickup-purely-local", "protected.txt");
  raiseRootResolver(db, root, ws, [{ path: "conflict.txt", gitlink: false }], NOW);
  const [target, counterpart] = [git(ws.path, "rev-parse", `task/${root.id}`), git(ws.path, "rev-parse", "refs/heads/main")];

  expect(await settleCleanResolverAtPickup(db, ws, resolverOf(), undefined, () => NOW)).toBe(true);

  const merged = git(ws.path, "rev-parse", `task/${root.id}`);
  expect(git(ws.path, "rev-parse", `${merged}^1`, `${merged}^2`)).toBe(`${target}\n${counterpart}`);
  expect(git(ws.path, "rev-parse", "refs/heads/main")).toBe(counterpart);
  expect(listEvents(db, resolverOf().id).find(({ kind }) => kind === "task_cancelled")).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_merged_cleanly: merged } });
});

/** 拾った解き手の session が何も commit せずに終わり、解放された後。 */
async function releasedUnfinished(name: string) {
  const { db, ws, root } = await conflictedRoot(name);
  const { resolver, place } = await pickedResolver(db, ws, root);
  const first = latestEventOfTask(db, resolver.id, "task_checkout_opened")!.payload.resolver_values!;
  releaseWorkspace(db, place, getTask(db, resolver.id)!, NOW);
  return { db, ws, root, resolver, first };
}

// spec story 42: 拾い直しても盤面が同じ merge を始め直す。解放は進行中の merge を取り置くので task/<id> に印つきの WIP は載らず、印は入れ子にならない
it("拾い直した解き手の checkout にも、記録した値と1重の conflict の印つきの進行中の merge がある", async () => {
  const { db, ws, resolver, first } = await releasedUnfinished("resolver-repickup");

  const again = await prepareAtPickup(db, ws, getTask(db, resolver.id)!);

  expect(latestEventOfTask(db, resolver.id, "task_checkout_opened")?.payload.resolver_values).toEqual(first);
  expect(git(again.path, "rev-parse", "MERGE_HEAD")).toBe(first.counterpart);
  const marked = readFileSync(join(again.path, "conflict.txt"), "utf8");
  expect(marked.match(/^<<<<<<< /gm)).toHaveLength(1);
  expect(git(again.path, "show", `${TASK_DIFF_START_REF}:conflict.txt`)).toBe(marked.trimEnd());
});

// ADR 0482 決定6 の終わりの文: 作業中に書く先が進んだ分は完了後の追いつきが受ける —— 拾い直しは前に記録した書く先の値のまま
it("書く先が進んだ後に拾い直した解き手は、前に記録した書く先の値のまま merge を始め直す", async () => {
  const { db, ws, root, resolver, first } = await releasedUnfinished("resolver-repickup-moved");
  const moved = boardAdvancesTaskBranch(db, ws, root.id, first.target, git(ws.path, "rev-parse", `${first.target}^{tree}`));

  const again = await prepareAtPickup(db, ws, getTask(db, resolver.id)!);

  expect(git(ws.path, "rev-parse", `task/${root.id}`)).toBe(moved);
  expect(latestEventOfTask(db, resolver.id, "task_checkout_opened")?.payload.resolver_values).toEqual(first);
  expect(git(again.path, "rev-parse", "MERGE_HEAD")).toBe(first.counterpart);
});

// ADR 0492 決定3: 早期統合復帰(ADR 0121)の例外も、未決着の解き手を持つ持ち主を pickup に戻さない
it("待っている子がすべて破綻した判断の範囲に入っても、未決着の解き手がいる持ち主は早期統合復帰で拾われない", () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const owner = registerTask(db, { type: "work", title: "owner", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const [a, b] = decomposeTaskViaWorker(db, owner, { reason: "split", children: ["A", "B"].map((title) => ({ title, purpose: "p", completion_criteria: "c" })) }, EXECUTOR, NOW);
  completeTask(db, getTask(db, b!.id)!, WORK_COMPLETION, EXECUTOR, NOW, "worker");
  declarePremiseBreach(db, getTask(db, a!.id)!, "module M is broken", EXECUTOR, NOW, "worker");
  expect(nextSlotTask(db)?.id).toBe(owner.id);
  const resolver = registerResolver(db, getTask(db, owner.id)!, { mark: ROOT_MARK(owner), conflicted: ["a.txt"], prNumber: null }, NOW)!;

  // 解き手そのものは候補から外し、持ち主が拾われるかだけを見る
  expect(nextSlotTask(db, undefined, undefined, undefined, undefined, [resolver.id])).toBeUndefined();
});

// ADR 0492 決定3・7: 根の解き手にも同じ規則 —— 解き手が pickup で記録した値の conflict が人間しか書けない path に当たれば、その merge back は
// `task/<root>` へ帰らず、解き手のブランチを運ぶ作業台と question が受ける
it("根の解き手が記録した値の conflict が人間しか書けない path に当たれば、完了の後も task/<root> へ merge back せず、作業台と question が受ける", async () => {
  const { db, ws, root } = await conflictedRoot("root-resolver-human-only", undefined, ".mcp.json");
  const { resolver, place } = await pickedResolver(db, ws, root);
  // 印を残したまま merge を閉じる —— 解き手の差分は始点(印つきの機械的な merge)から変わらないので門は拒まない
  git(place.path, "add", "-A");
  git(place.path, "commit", "--quiet", "--no-edit");
  releaseWorkspace(db, place, completeAtGate(db, resolver, gate(db, resolver, place).tip, NOW), NOW, true, undefined, undefined, true);
  const target = `task/${root.id}`;
  const before = git(ws.path, "rev-parse", target);

  deliverMergeBacksNow(db, ws, NOW);

  expect(git(ws.path, "rev-parse", target)).toBe(before);
  const questions = listChildren(db, root.id).filter(({ type, status }) => type === "question" && status === "todo");
  expect(questions.map(({ question_merge_back_target, question_merge_back_carried }) => [question_merge_back_target, question_merge_back_carried])).toEqual([[target, `task/${resolver.id}`]]);
});

it.each(["main", "parent"])("%s から依存を運ぶ解き手は、必要な commit が届いたときだけ退く", async (side) => {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const { workspace } = await makeLandingWorkspace("dependency-conflict");
  rememberFixtureHeadRepos(db);
  const add = (parent_id?: string) => registerTask(db, {
    type: "work", workspace: parent_id ? undefined : workspace.name, parent_id, title: "work", purpose: "p", completion_criteria: "c",
  }, NOW, ...HUMAN_WEBUI);
  const parent = add();
  seedTaskBranch(db, workspace, parent.id);
  const owner = side === "main" ? parent : add(parent.id);
  const target = `task/${owner.id}`;
  const carried = side === "main" ? COUNTERPART : `refs/heads/task/${parent.id}`;
  const change = (ref: string, value: string) => {
    const old = git(workspace.path, "rev-parse", ref);
    git(workspace.path, "checkout", "--detach", old);
    commitWork(workspace.path, "conflict.txt", value);
    const tip = git(workspace.path, "rev-parse", "HEAD");
    boardRefWriter(db, workspace, SETUP_REF_WRITE)(ref, tip, () => git(workspace.path, "update-ref", ref, tip, old));
    git(workspace.path, "checkout", "main");
    return tip;
  };
  if (owner !== parent) seedTaskBranch(db, workspace, owner.id);
  await leaveBaseline(db, workspace);
  change(`refs/heads/${target}`, "mine");
  const sha = change(carried, "theirs");
  appendEvent(db, { taskId: owner.id, actorId: BOARD_ACTOR_ID, origin: "board", at: NOW,
    payload: { kind: "dependency_required", source: carried, sha, workspace: workspace.name } });

  const pass = () => deliverMergeBacksNow(db, workspace, NOW);
  pass();
  pass();
  const pair = { target, carried };
  expect(listChildren(db, owner.id).map(child => resolverMarkOf(db, child.id))).toEqual([{ target, counterpart: carried }]);
  expect(undeliveredAtStart(db, workspace, workspace.name, getTask(db, owner.id)!, () => NOW)).toHaveLength(1);
  expect(judgedPairRetirement(db, workspace, pair, () => NOW)).toBeUndefined();
  expect(hasUnfinishedChildren(db, owner.id)).toBe(true);
  const [resolver] = listChildren(db, owner.id);
  cancelTaskDirectly(db, resolver!, null, NOW, {}, "webui");
  pass();
  const receiver = listChildren(db, owner.id).find(child => child.status === "todo");
  expect(receiver).toMatchObject({ type: "question", question_merge_back_target: target });

  git(workspace.path, "checkout", target);
  git(workspace.path, "merge", "-s", "ours", carried, "-m", "resolved");
  expect(undeliveredAtStart(db, workspace, workspace.name, getTask(db, owner.id)!, () => NOW)).toEqual([]);
  expect(judgedPairRetirement(db, workspace, pair, () => NOW)).toEqual({ reason: "carried_in_target" });
});

it.each(["保護ブランチ", "親"])("%sから届いた、別の task が書いた依存を task の差分に数えず、完了の門はその履歴を通す", async (side) => {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const { workspace: named } = await makeLandingWorkspace("dependency-diff");
  rememberFixtureHeadRepos(db);
  const add = (parent_id?: string) =>
    registerTask(db, { type: "work", workspace: parent_id ? undefined : named.name, parent_id, title: "work", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const giver = add();
  checkoutTaskBranch(db, named, giver.id);
  const owner = add(side === "親" ? giver.id : undefined);
  seedTaskBranch(db, named, owner.id);
  commitWork(named.path, "dependency.txt", "delivered");
  const sha = git(named.path, "rev-parse", "HEAD");
  git(named.path, "checkout", "main");
  if (side === "保護ブランチ") git(named.path, "push", "--quiet", named.repo!, `${sha}:main`);
  await leaveBaseline(db, named);
  appendEvent(db, { taskId: owner.id, actorId: BOARD_ACTOR_ID, origin: "board", at: NOW,
    payload: { kind: "dependency_required", source: side === "親" ? `refs/heads/task/${giver.id}` : COUNTERPART, sha, workspace: named.name } });
  deliverMergeBacksNow(db, named, NOW);

  const picked = pickupTask(db, getTask(db, owner.id)!, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, named, picked);
  expect(git(place.path, "show", "HEAD:dependency.txt")).toBe("delivered");
  commitWork(place.path, "mine.txt", "mine");
  expect(() => gate(db, picked, place)).not.toThrow();
  expect(git(place.path, "diff", "--name-only", TASK_DIFF_START_REF, "HEAD")).toBe("mine.txt");
});
