import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { DomainError } from "../src/domain-error.js";
import { listEvents } from "../src/events.js";
import { submitAnswer } from "../src/human-verbs.js";
import { cancelTaskDirectly, completeTask, getTask, listChildren, registerFailureQuestion, resolverMarkOf, type Task } from "../src/tasks.js";
import { workbenchPath } from "../src/workbench.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, settleReviews, WORK_COMPLETION } from "./harness.js";
import { answerPromotion, catchUpConflictRoot, completeResolver, convergeOn, promotionFailures, resolversOf } from "./landing-fixture.js";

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
