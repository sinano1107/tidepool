import { expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { latestEventOfTask } from "../src/events.js";
import { questionAnnotations } from "../src/human-reads.js";
import { submitAnswer } from "../src/human-verbs.js";
import { landingState, promotionAbandoned, registerPrPromotionFailureQuestion, writePrOutcome, yetToLand } from "../src/landing.js";
import { completeTask, getTask, pickupTask, workspacesWithLiveTasks } from "../src/tasks.js";
import { sessionInTeardown } from "../src/teardown.js";
import type { StopSession } from "../src/watchdog.js";
import { auditorRcaOn, completeOnTaskBranch, decomposeTaskViaWorker, failEventInsert, GIT_FIXTURE_TEST_TIMEOUT, recordTaskBranchCreated, WORK_COMPLETION } from "./harness.js";
import { askedPr, attachUnsettledChild, boardEvents, MINUTE, mergeBackResolverUnderRoot, openPromotionQuestions, recordPrOpenedOutsideConvergence } from "./landing-fixture.js";

// ADR 0555 決定5: 昇格失敗の question の「打ち切る」。domain 層の釘(ADR 0107)—— 扉ごとの写像は drop-work-boundary.test.ts、開いた merge question の引退は landing-pr-repo.test.ts が言う。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

type Scene = Pick<Awaited<ReturnType<typeof askedPr>>, "db" | "clock" | "workspace" | "github" | "landing" | "root">;
const DROP = "drop this work";

/** 根の昇格が失敗して question が開き、人間が答える場面。 */
function failed<S extends Scene>(c: S) {
  registerPrPromotionFailureQuestion(c.db, c.root, "push rejected", c.clock.now());
  const question = getTask(c.db, openPromotionQuestions(c.db, c.root.id)[0]!.id)!;
  const stopped: string[] = [];
  const stopSession: StopSession = (taskId, recordStop) => {
    stopped.push(taskId);
    recordStop();
    return undefined;
  };
  const answer = (option: string, { comment, stopApproval }: { comment?: string; stopApproval?: string } = {}) =>
    submitAnswer(
      { db: c.db, pollNow: () => {}, landing: c.landing, workspace: c.workspace, github: c.github, stopSession },
      getTask(c.db, question.id)!, [option], comment, () => c.clock.now(), "webui", false, undefined, stopApproval,
    );
  const status = ({ id }: { id: string }) => getTask(c.db, id)!.status;
  return { ...c, question, answer, stopped, status };
}

it("「打ち切る」は、根の下の未決着の task を登録者によらず cancel し、断った記録を根に刻む", async () => {
  const { db, clock, root, question, answer, status } = failed(await askedPr("drop-cancels"));
  const human = attachUnsettledChild(db, clock, root.id);
  const [agent] = decomposeTaskViaWorker(db, human, { reason: "split", children: [{ title: "agent's child", purpose: "p", completion_criteria: "c" }] }, "deckhand", clock.now());
  const rca = auditorRcaOn(db, root, clock.now());

  await answer(DROP);

  expect([human, agent!, rca].map(status)).toEqual(["cancelled", "cancelled", "cancelled"]);
  expect(latestEventOfTask(db, agent!.id, "task_cancelled")).toMatchObject({ actor_id: HUMAN_ACTOR_ID, payload: { origin_question_id: question.id } });
  expect(status(root)).toBe("done");
  expect(landingState(db, getTask(db, root.id)!)).toBe("dropped");
  expect(boardEvents(db, root.id, "landing_declined")).toEqual([
    { actor_id: HUMAN_ACTOR_ID, origin: "webui", payload: expect.objectContaining({ question_id: question.id, dropped: true }) },
  ]);
  // 子が走らないことを知らせる盤面の行は出ない
  expect(boardEvents(db, root.id, "decision_logged").filter(({ actor_id }) => actor_id === BOARD_ACTOR_ID)).toEqual([]);
});

it("断った記録が書けなければ、cancel も question の引退も回答ごと巻き戻る", async () => {
  const { db, clock, root, question, answer, status } = failed(await askedPr("drop-rollback"));
  const child = attachUnsettledChild(db, clock, root.id);
  failEventInsert(db, "landing_declined");

  await expect(answer(DROP)).rejects.toThrow("landing_declined write failed");

  expect([child, question].map(status)).toEqual(["todo", "todo"]);
  expect(landingState(db, getTask(db, root.id)!)).toBe("merge_question");
});

it("走っている task があれば「打ち切る」はその task を名指して拒まれ、何も変わらない。停止を承認して答え直せば、session を止めてから全部 cancel する", async () => {
  const { db, clock, root, question, answer, stopped, status } = failed(await askedPr("drop-running"));
  const running = attachUnsettledChild(db, clock, root.id);
  const waiting = attachUnsettledChild(db, clock, root.id);
  pickupTask(db, running, "deckhand", clock.now());
  const untouched = () => [running, waiting, question].map(status);

  for (const stopApproval of [undefined, waiting.id]) {
    await expect(answer(DROP, { stopApproval })).rejects.toMatchObject({ details: { kind: "running_task", task_id: running.id, title: "repair" } });
  }
  expect(untouched()).toEqual(["in_progress", "todo", "todo"]);
  expect(stopped).toEqual([]);
  expect(landingState(db, getTask(db, root.id)!)).toBe("merge_question");

  await answer(DROP, { stopApproval: running.id, comment: "no longer wanted" });

  expect(stopped).toEqual([running.id]);
  expect(untouched()).toEqual(["cancelled", "cancelled", "done"]);
  expect(sessionInTeardown(db)).toMatchObject({ taskId: running.id, humanStop: { reason: "no longer wanted" } });
  expect(landingState(db, getTask(db, root.id)!)).toBe("dropped");
});

it("走っている解き手は、人間の承認なしに盤面が止め、持ち主と一緒に倒れたと記録する(ADR 0492 決定8)", async () => {
  const scene = await mergeBackResolverUnderRoot("drop-resolver", { pr: true });
  const { db, clock, root, answer, stopped, status } = failed(scene);
  pickupTask(db, scene.resolver, "deckhand", clock.now());

  await answer(DROP);

  expect(stopped).toEqual([scene.resolver.id]);
  expect(status(scene.resolver)).toBe("cancelled");
  expect(latestEventOfTask(db, scene.resolver.id, "task_cancelled")).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_owner_fell: root.id } });
});

it("停止の承認は「打ち切る」だけが受け、古い名前の答えは受けない", async () => {
  const { question, answer, status } = failed(await askedPr("drop-refusals"));

  await expect(answer("abandon promotion", { stopApproval: "some-task" })).rejects.toThrow('only the answer "drop this work" takes a stop approval');
  await expect(answer("end landing")).rejects.toThrow("is not one of item 0's options");

  expect(status(question)).toBe("todo");
});

it("question は「打ち切る」の結果の説明と、cancel で成果が捨てられる done の work を出す", async () => {
  const { db, clock, root, question } = failed(await askedPr("drop-annotations"));
  const repair = attachUnsettledChild(db, clock, root.id);
  const [done] = decomposeTaskViaWorker(db, repair, { reason: "split", children: [{ title: "finished part", purpose: "p", completion_criteria: "c" }] }, "deckhand", clock.now());
  pickupTask(db, done!, "deckhand", clock.now());
  recordTaskBranchCreated(db, done!.id);
  completeOnTaskBranch(db, done!, "deckhand", clock.now());

  const annotations = questionAnnotations(db, question);

  expect(annotations.option_descriptions[DROP]).toMatch(/not delivered.*every unsettled task under this one is cancelled/);
  expect(annotations.discards).toEqual([{ id: done!.id, title: "finished part" }]);
});

it("断念した根を後から打ち切れば、断念とは読まれず、収束も問い直さず、走査は下に task が登録されても PR を読まない", async () => {
  const c = failed(await askedPr("drop-after-abandon"));
  const { db, clock, root, landing, github } = c;
  const readsOfScan = async () => {
    const before = github.stateChecks.length;
    await clock.advance(10 * MINUTE);
    await landing.tick("outside_merge");
    return github.stateChecks.length - before;
  };
  await c.answer("abandon promotion");
  expect(promotionAbandoned(db, root.id)).toBe(true);
  expect(await readsOfScan()).toBe(1);

  await failed(c).answer(DROP);
  attachUnsettledChild(db, clock, root.id);

  expect(promotionAbandoned(db, root.id)).toBe(false);
  expect(await readsOfScan()).toBe(0);
  await landing.converge();
  expect(openPromotionQuestions(db, root.id)).toEqual([]);
});

it.each([
  ["merge", { kind: "pr_merge_observed", pr_number: 1, head: "f".repeat(40) }, "merge_observed"],
  ["閉じた", { kind: "pr_close_observed", pr_number: 1 }, "dropped"],
] as const)("PR の%s記録がある根を打ち切れば、着地の状態は merge・打ち切り・閉じた の順に読まれる", async (_, outcome, state) => {
  const { db, clock, root, answer } = failed(await askedPr("drop-outcome"));
  writePrOutcome(db, root.id, outcome, clock.now());

  await answer(DROP);

  expect(landingState(db, getTask(db, root.id)!)).toBe(state);
});

it("打ち切った根の下の完了済みの task は、自分の PR を持たなければ、着地を待っているとは読まれない", async () => {
  const { db, clock, root, answer } = failed(await askedPr("drop-done-child"));
  const child = attachUnsettledChild(db, clock, root.id);
  pickupTask(db, child, "deckhand", clock.now());
  completeTask(db, getTask(db, child.id)!, WORK_COMPLETION, "deckhand", clock.now(), "worker");
  const waiting = () => ({ child: yetToLand(db, child.id), workspaces: workspacesWithLiveTasks(db).length });
  expect(waiting()).toEqual({ child: true, workspaces: 1 });

  await answer(DROP);
  expect(waiting()).toEqual({ child: false, workspaces: 0 });

  recordPrOpenedOutsideConvergence(db, getTask(db, child.id)!, 2, clock.now(), { authority: { merge: "external" } });
  expect(waiting()).toEqual({ child: true, workspaces: 1 });
});
