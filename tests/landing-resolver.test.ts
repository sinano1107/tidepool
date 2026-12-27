import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { DomainError } from "../src/domain-error.js";
import { listEvents, listEventsOfKinds } from "../src/events.js";
import { submitAnswer } from "../src/human-verbs.js";
import { registerPrPromotionFailureQuestion } from "../src/landing.js";
import { cancelTaskDirectly, completeTask, getTask, listChildren, liveCatchUpWorkbench, registerFailureQuestion, registerResolver, registerTask, resolverMarkOf, settleQuestionAsObserved, type Task } from "../src/tasks.js";
import { workbenchPath } from "../src/workbench.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, settleReviews, WORK_COMPLETION } from "./harness.js";
import { answerPromotion, catchUpConflictRoot, completeResolver, convergeOn, handOffResolver, openPromotionQuestions, promotionFailures, resolversOf, settleRepairNotMergedBack } from "./landing-fixture.js";

// ADR 0482 決定2・5 / ADR 0492 決定3: 昇格の追いつきの conflict は、作業台の代わりに盤面が立てる解き手が受ける

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

type Conflicted = Awaited<ReturnType<typeof catchUpConflictRoot>>;

const resolvers = (c: Conflicted) => resolversOf(c.db, c.repair.id);
const workbenchOpened = (c: Conflicted) => existsSync(workbenchPath(c.workbenchBase, { task: c.repair.id }, "origin/main"));

it("追いつきが conflict すると盤面は解き手を立て、昇格の失敗の question も作業台も開かず、着地は解き手を待つ", async () => {
  const c = await catchUpConflictRoot("resolver-raised");

  expect(await convergeOn(c.landing, c.repair.id)).toEqual({ kind: "deferred", reason: "live_receivers", count: 1 });

  const [resolver] = resolvers(c);
  expect(resolverMarkOf(c.db, resolver!.id)).toEqual({ target: c.target, counterpart: "refs/remotes/origin/main" });
  expect(listEvents(c.db, resolver!.id).find(({ kind }) => kind === "task_registered")?.actor_id).toBe(BOARD_ACTOR_ID);
  // ADR 0459 決定1: 根を実装した担い手(fixture の根は "worker" が完了した)
  expect(resolver!.assignee).toBe("worker");
  expect(resolver!.purpose).toContain("these paths conflicted, with zdiff3 conflict markers: repair.txt.");
  expect(promotionFailures(c.db, c.repair.id)).toEqual([]);
  expect(workbenchOpened(c)).toBe(false);
  expect(c.github.requests).toEqual([]);

  // 次の回も門が解き手を待たせ、解き手を重ねない
  expect(await convergeOn(c.landing, c.repair.id)).toEqual({ kind: "deferred", reason: "live_receivers", count: 1 });
  expect(resolvers(c)).toHaveLength(1);
});

it("解き手が merge を解いて完了すると、merge back で task/<root> に帰り、昇格が進んで PR が開く", async () => {
  const c = await catchUpConflictRoot("resolver-resolves");
  await convergeOn(c.landing, c.repair.id);
  const [resolver] = resolvers(c);
  await completeResolver(c.db, c.clock, c.workspace, resolver!, (checkout) => {
    expect(readFileSync(join(checkout, "repair.txt"), "utf8")).toContain("|||||||");
    writeFileSync(join(checkout, "repair.txt"), "protected version\ntask version\n");
  });

  expect(await convergeOn(c.landing, c.repair.id)).toMatchObject({ kind: "landed", form: "pull_request_opened" });

  expect(git(c.workspace.path, "show", `${c.target}:repair.txt`)).toBe("protected version\ntask version");
  expect(c.github.requests).toEqual([expect.objectContaining({ branch: c.target, base: "main" })]);
  expect(promotionFailures(c.db, c.repair.id)).toEqual([]);
});

// ADR 0482 決定8 / ADR 0092 決定1: 解き手の完了時レビューは done の解き手の付帯子で、根の着地の門の数に入る
it("新しい行を持つ解決で完了した解き手の review が決着するまで根の着地は待ち、決着すれば PR が開く", async () => {
  const c = await catchUpConflictRoot("resolver-review-holds-landing");
  await convergeOn(c.landing, c.repair.id);
  const [resolver] = resolvers(c);
  await completeResolver(c.db, c.clock, c.workspace, resolver!, (checkout) => writeFileSync(join(checkout, "repair.txt"), "protected version\ntask version\nwritten by the resolver\n"));

  expect(await convergeOn(c.landing, c.repair.id)).toEqual({ kind: "deferred", reason: "attached_children", count: 1 });
  expect(c.github.requests).toEqual([]);

  settleReviews(c.db, c.clock.now());
  expect(await convergeOn(c.landing, c.repair.id)).toMatchObject({ kind: "landed", form: "pull_request_opened" });
});

it("区切りに3本目の解き手が要れば、作業台を開いて昇格の失敗の question を立てる", async () => {
  const c = await catchUpConflictRoot("resolver-third");
  for (let raised = 1; raised <= 2; raised++) {
    await convergeOn(c.landing, c.repair.id);
    expect(resolvers(c)).toHaveLength(raised);
    // 解き手が何も運ばずに完了した —— 次の回の追いつきはまた conflict する
    const resolver = resolvers(c).at(-1)!;
    completeTask(c.db, resolver, WORK_COMPLETION, "worker", c.clock.now(), "worker");
  }

  expect(await convergeOn(c.landing, c.repair.id)).toMatchObject({ kind: "failed", reason: "promotion_failed" });

  expect(resolvers(c)).toHaveLength(2);
  const [failure] = promotionFailures(c.db, c.repair.id);
  c.expectA2(failure!.purpose);
});

const FALLS: Record<string, (c: Conflicted, resolver: Task) => Promise<unknown> | unknown> = {
  "人間が cancel した": (c, resolver) => cancelTaskDirectly(c.db, resolver, null, c.clock.now(), {}, "webui"),
  "failure question で abandon された": async (c, resolver) => {
    registerFailureQuestion(c.db, resolver, "the resolver failed", "the session ended", c.clock.now());
    const question = listChildren(c.db, resolver.id).find(({ type }) => type === "question")!;
    await submitAnswer({ db: c.db, pollNow: () => {}, landing: c.landing, workspace: c.workspace }, question, [question.question_cancel_option!], undefined, () => c.clock.now(), "webui");
  },
};

it.each(Object.keys(FALLS))("解き手が%sら、盤面は作業台を task/<root> から開いて昇格の失敗の question を立てる", async (how) => {
  const c = await catchUpConflictRoot(`resolver-fall-${Object.keys(FALLS).indexOf(how)}`);
  await convergeOn(c.landing, c.repair.id);
  const [resolver] = resolvers(c);
  const before = git(c.workspace.path, "rev-parse", c.target);

  await FALLS[how]!(c, resolver!);
  expect(getTask(c.db, resolver!.id)?.status).toBe("cancelled");

  expect(await convergeOn(c.landing, c.repair.id)).toMatchObject({ kind: "failed", reason: "promotion_failed" });
  const [failure] = promotionFailures(c.db, c.repair.id);
  c.expectA2(failure!.purpose);
  expect(git(c.workbench(), "rev-parse", c.target)).toBe(before);
  expect(resolvers(c)).toHaveLength(1);
});

it("別の失敗で開いていた昇格失敗 question への retry が追いつきの conflict に当たれば、回答を拒んで解き手を立て、作業台は開かない", async () => {
  const c = await catchUpConflictRoot("resolver-on-retry", { openFailure: true });
  const [failure] = promotionFailures(c.db, c.repair.id);

  const pollNow = vi.fn();

  const refusal = await answerPromotion(c.db, c.clock, c.landing, c.workspace, failure!, "retry", pollNow).then(() => undefined, (err: unknown) => err);

  expect(refusal).toBeInstanceOf(DomainError);
  expect((refusal as Error).message).toContain(
    `main does not merge cleanly into ${c.target}, so the board raised a conflict resolver to resolve that merge; this answer is refused. ` +
      "Answer `retry` again once the conflict resolver has finished. A conflict resolver is ",
  );
  expect(resolvers(c)).toHaveLength(1);
  // ADR 0119 決定2: 解き手の登録は pickup の契機 —— 拒まれた回答も poll を撃つ
  expect(pollNow).toHaveBeenCalled();
  expect(getTask(c.db, failure!.id)?.status).toBe("todo");
  expect(workbenchOpened(c)).toBe(false);
  expect(c.github.requests).toEqual([]);

  // 解き手が生きている間の答え直しは、着地の門の待ちを言って拒まれる
  const again = await answerPromotion(c.db, c.clock, c.landing, c.workspace, failure!, "retry").then(() => undefined, (err: unknown) => err);
  expect((again as Error).message).toContain("cannot land yet: 1 conflict resolver(s) on the branches this lands are unsettled; answer again once they have finished. A conflict resolver is ");
  expect(resolvers(c)).toHaveLength(1);
});

// ADR 0459 決定5: 写した担い手が assignee の門を通らなければ、解き手を立てずに人間の道(作業台と question)へ倒す
it("根の担い手が assignee の門を通らなければ、解き手を立てず作業台を開いて昇格の失敗の question を立てる", async () => {
  const c = await catchUpConflictRoot("resolver-assignee-refused", { assigneeDeps: { agentRegistered: () => false } });

  expect(await convergeOn(c.landing, c.repair.id)).toMatchObject({ kind: "failed", reason: "promotion_failed" });

  expect(resolvers(c)).toEqual([]);
  c.expectA2(promotionFailures(c.db, c.repair.id)[0]!.purpose);
});

// ADR 0482 決定5 / ADR 0492 決定7: 人間しか書けない path・gitlink に当たる conflict には解き手を立てず、初めから作業台が受ける
const UNRESOLVABLE: Record<string, (repo: string, side: "protected" | "task") => void> = {
  "人間しか書けない path": (repo, side) => commitWork(repo, ".mcp.json", `{"side": "${side}"}\n`),
  gitlink: (repo, side) => {
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${(side === "task" ? "1" : "2").repeat(40)},mod`);
    git(repo, "commit", "--quiet", "-m", `point mod at the ${side} commit`);
  },
};

it.each(Object.keys(UNRESOLVABLE))("追いつきの conflict が%sに当たれば、解き手を立てず作業台を開いて昇格の失敗の question を立てる", async (on) => {
  const c = await catchUpConflictRoot(`resolver-unresolvable-${Object.keys(UNRESOLVABLE).indexOf(on)}`, { conflict: UNRESOLVABLE[on] });

  expect(await convergeOn(c.landing, c.repair.id)).toMatchObject({ kind: "failed", reason: "promotion_failed" });

  expect(resolvers(c)).toEqual([]);
  c.expectA2(promotionFailures(c.db, c.repair.id)[0]!.purpose);
});

// ADR 0482 決定5 / ADR 0492 決定6: 作業台を開いた根には、その question が開いている間(取り込みまで)新しい解き手を立てない
it("追いつきの作業台の question が開いている根は、取り込みの無い retry が conflict しても解き手を立てず、作業台を言って拒む", async () => {
  let registered = false;
  const c = await catchUpConflictRoot("resolver-held-by-workbench", { assigneeDeps: { agentRegistered: () => registered } });
  await convergeOn(c.landing, c.repair.id);
  const [failure] = promotionFailures(c.db, c.repair.id);
  registered = true;

  const refusal = await answerPromotion(c.db, c.clock, c.landing, c.workspace, failure!, "retry").then(() => undefined, (err: unknown) => err);

  expect(refusal).toBeInstanceOf(DomainError);
  c.expectA2((refusal as Error).message);
  expect(resolvers(c)).toEqual([]);
  expect(openPromotionQuestions(c.db, c.repair.id).map(q => q.id)).toEqual([failure!.id]);
});

it("観測で閉じた追いつきの作業台に残った tip を push 失敗の retry は取り込まない", async () => {
  const c = await catchUpConflictRoot("stale-workbench", { fallen: true });
  await convergeOn(c.landing, c.repair.id);
  const [question] = promotionFailures(c.db, c.repair.id);
  c.resolve();
  settleQuestionAsObserved(c.db, question!.id, { kind: "conflict_settled_outside_observed", observed: "pr_head_moved" }, c.clock.now());
  registerPrPromotionFailureQuestion(c.db, c.repair, "push failed", c.clock.now());
  const [failure] = promotionFailures(c.db, c.repair.id).filter(q => q.status === "todo");
  const before = git(c.workspace.path, "rev-parse", c.target);

  // 追いつきまで進み、残った tip を使わずに同じ conflict に当たった
  await expect(answerPromotion(c.db, c.clock, c.landing, c.workspace, failure!, "retry")).rejects.toThrow(`main does not merge cleanly into ${c.target}`);

  expect(git(c.workspace.path, "rev-parse", c.target)).toBe(before);
});

// ADR 0492 決定5・6: 回答の中で開いた作業台も、question が開いている間は `task/<root>` の生きている受け手 —— 盤面は子を運ばない
it("別の失敗で開いていた question への retry が作業台へ倒れた後に届いていない子は、作業台が開いている間 task/<root> へ運ばれない", async () => {
  const c = await catchUpConflictRoot("resolver-hold-after-answer-fall", { openFailure: true, fallen: true });
  const [failure] = promotionFailures(c.db, c.repair.id);
  await answerPromotion(c.db, c.clock, c.landing, c.workspace, failure!, "retry").catch(() => undefined);
  await settleRepairNotMergedBack(c.db, c.clock, c.workspace, c.repair.id, "child.txt");

  await convergeOn(c.landing, c.repair.id);

  expect(() => git(c.workspace.path, "show", `${c.target}:child.txt`)).toThrow();
});

// ADR 0482 決定5: 印は作業台の取り込みで外れる —— 取り込みは区切りを始め直し、その後に起きた conflict にはまた解き手を立てる
it("追いつきの作業台を取り込んだ retry が push の後で止まり、その後に保護ブランチが conflict する変更で進めば、次の retry は解き手を立てる", async () => {
  const c = await catchUpConflictRoot("resolver-after-intake", { fallen: true });
  await convergeOn(c.landing, c.repair.id);
  const [failure] = promotionFailures(c.db, c.repair.id);
  expect(() => git(c.workbench(), "merge", "board/origin/main")).toThrow();
  writeFileSync(join(c.workbench(), "repair.txt"), "resolved by the human\n");
  git(c.workbench(), "commit", "--quiet", "--all", "--no-edit");
  c.github.scriptFailure(new Error("GitHub is down"));
  await answerPromotion(c.db, c.clock, c.landing, c.workspace, failure!, "retry").catch(() => undefined);
  expect(listEventsOfKinds(c.db, ["workbench_taken_in"])).toHaveLength(1);
  c.github.scriptFailure(null);
  await c.advanceOrigin("repair.txt", "protected again\n");

  const refusal = await answerPromotion(c.db, c.clock, c.landing, c.workspace, failure!, "retry").then(() => undefined, (err: unknown) => err);

  expect((refusal as Error).message).toContain("so the board raised a conflict resolver to resolve that merge; this answer is refused.");
  expect(resolvers(c).filter(({ status }) => status === "todo")).toHaveLength(1);
});

// ADR 0503 決定1・2: (task/<root>, 保護ブランチ) を名指す question は1つ —— 取り込みで専有が解けた question が開いたまま次の conflict も作業台が受けるなら、
// 同じ question がもう一度専有する
it("追いつきの作業台を取り込んだ retry が push の後で止まり、次の conflict も作業台が受ける根では、同じ question が書く先を専有し直し、2つ目を立てない", async () => {
  const c = await catchUpConflictRoot("workbench-after-intake", { assigneeDeps: { agentRegistered: () => false } });
  await convergeOn(c.landing, c.repair.id);
  const [question] = promotionFailures(c.db, c.repair.id);
  expect(() => git(c.workbench(), "merge", "board/origin/main")).toThrow();
  commitWork(c.workbench(), "repair.txt", "resolved by the human\n");
  c.github.scriptFailure(new Error("GitHub is down"));
  await expect(answerPromotion(c.db, c.clock, c.landing, c.workspace, question!, "retry")).rejects.toThrow("GitHub is down");
  expect(liveCatchUpWorkbench(c.db, c.repair.id, "refs/remotes/origin/main")).toBeUndefined();
  c.github.scriptFailure(null);
  await c.advanceOrigin("repair.txt", "protected again\n");

  await expect(answerPromotion(c.db, c.clock, c.landing, c.workspace, question!, "retry")).rejects.toThrow("main does not merge cleanly");

  expect(openPromotionQuestions(c.db, c.repair.id).map(({ id }) => id)).toEqual([question!.id]);
  expect(liveCatchUpWorkbench(c.db, c.repair.id, "refs/remotes/origin/main")).toBe(question!.id);
});

it("追いつきの作業台が書く先を専有していれば、別の retry の拒否文がその question を名指す", async () => {
  const c = await catchUpConflictRoot("catch-up-refusal", { openFailure: true, fallen: true });
  const [failure] = promotionFailures(c.db, c.repair.id);
  const retry = () => answerPromotion(c.db, c.clock, c.landing, c.workspace, failure!, "retry");
  await expect(retry()).rejects.toThrow("does not merge cleanly");
  const question = promotionFailures(c.db, c.repair.id).find(q => q.id !== failure!.id)!;

  await expect(retry()).rejects.toThrow(`is held by catch-up workbench question ${question.id}`);
});

it("託した question は着地の門で一度だけ数え、retry の拒否文が名指す", async () => {
  const c = await catchUpConflictRoot("handoff-refusal", { openFailure: true });
  const [failure] = promotionFailures(c.db, c.repair.id);
  const retry = () => answerPromotion(c.db, c.clock, c.landing, c.workspace, failure!, "retry");
  await expect(retry()).rejects.toThrow("raised a conflict resolver");
  const handoff = await handOffResolver(c, resolvers(c)[0]!);

  await expect(retry()).rejects.toThrow(
    `cannot land yet: the open resolver handoff question(s) (${handoff.id}) hold content this lands; answer them first, then answer again.`,
  );
});

// ADR 0492 決定4: 積み残しの retry は収束を突くだけ —— 着地が生きている受け手を待つだけなら回答は通る
it("根の解き手が託した question が開いている間の積み残しの question への retry は受理され、task/<root> に書かない", async () => {
  const c = await catchUpConflictRoot("left-behind-beside-handoff");
  await convergeOn(c.landing, c.repair.id);
  const handoff = await handOffResolver(c, resolvers(c)[0]!);
  const title = "PR promotion left content behind: repair";
  const leftBehind = registerTask(
    c.db,
    {
      type: "question",
      title,
      purpose: "p",
      completion_criteria: "c",
      question: [{ title, options: ["retry", "abandon promotion"], recommendation: "retry" }],
      question_kind: { kind: "pr_promotion_retry", task_id: c.repair.id, tip: null, left_behind: true },
    },
    c.clock.now(),
    BOARD_ACTOR_ID,
    "board",
  );
  const before = git(c.workspace.path, "rev-parse", c.target);

  await answerPromotion(c.db, c.clock, c.landing, c.workspace, leftBehind, "retry");

  expect(getTask(c.db, leftBehind.id)?.status).toBe("done");
  expect(getTask(c.db, handoff.id)?.status).toBe("todo");
  expect(git(c.workspace.path, "rev-parse", c.target)).toBe(before);
});

// ADR 0500 決定2: 運ぶものの無い根は push せずに着地を終える —— 作業台の retry では、人間の tip を取り込んで追いついた後に比べる
it("根の内容が盤面の外で保護ブランチに届いた後の追いつきの作業台への retry は、PR を開かず運ぶものの無い着地として終える", async () => {
  const c = await catchUpConflictRoot("workbench-nothing-to-land", { fallen: true });
  await convergeOn(c.landing, c.repair.id);
  const [question] = promotionFailures(c.db, c.repair.id);
  await c.advanceOrigin("repair.txt", "task version\n");

  await answerPromotion(c.db, c.clock, c.landing, c.workspace, question!, "retry");

  expect(listEvents(c.db, c.repair.id).map(({ kind }) => kind)).toContain("nothing_to_land");
  expect(c.github.pushes).toEqual([]);
  expect(c.github.requests).toEqual([]);
  expect(getTask(c.db, question!.id)?.status).toBe("done");
});

// ADR 0492 決定2: 根の解き手の上限は変えない —— 同じ task/<root> を書く先とする merge back の解き手は、保護ブランチとの区切りの数に入らない
it("task/<root> への merge back の解き手が2本決着した後でも、追いつきの conflict には根の解き手が立つ", async () => {
  const c = await catchUpConflictRoot("resolver-cap-ignores-merge-back");
  for (const carried of ["a", "b"]) {
    const mergeBack = registerResolver(c.db, getTask(c.db, c.repair.id)!, { mark: { target: c.target, counterpart: `refs/heads/task/${carried}` }, conflicted: ["x.txt"], prNumber: null }, c.clock.now())!;
    completeTask(c.db, mergeBack, WORK_COMPLETION, "worker", c.clock.now(), "worker");
  }

  expect(await convergeOn(c.landing, c.repair.id)).toEqual({ kind: "deferred", reason: "live_receivers", count: 1 });

  expect(resolvers(c).filter(({ id }) => resolverMarkOf(c.db, id)?.counterpart === "refs/remotes/origin/main")).toHaveLength(1);
});
