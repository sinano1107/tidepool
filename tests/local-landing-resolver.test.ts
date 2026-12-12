import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { workbenchPath } from "../src/workbench.js";
import {
  api,
  bootTidepool,
  checkoutOf,
  commitWork,
  completeIntegrationReviews,
  completeViaMcp,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  makeWorkspace,
  questions,
  registerWork,
  type Tidepool,
} from "./harness.js";

// ADR 0482 決定10: purely-local のローカル着地の `merge` 回答が conflict すれば、回答を拒んで解き手を立て、人間は解決の後に答え直す

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;

afterEach(async () => {
  await t?.stop();
});

const answer = (board: Tidepool, questionId: string) => api(board.baseUrl, "POST", `/api/tasks/${questionId}/answer`, { answers: ["merge"] });

/** その work の開いている着地 question。 */
async function landingQuestionFor(board: Tidepool, taskId: string): Promise<any> {
  return (await questions(board)).find((q) => q.question_pending_local_merge_task_id === taskId && q.status === "todo");
}

/** 同じファイルを変えた2件を続けて完了させ、1件目を着地させた盤面 —— 2件目の `merge` は保護ブランチと conflict する。 */
async function conflictingSecondLanding(board: Tidepool) {
  const works = [];
  for (const name of ["first", "second"]) {
    const work = await registerWork(board, `${name} of the conflicting pair`);
    commitWork(checkoutOf(board.db, work.id), "feature.txt", `from the ${name} task\n`);
    await completeViaMcp(board, work.id);
    await completeIntegrationReviews(board, work.id);
    works.push(work);
  }
  const [first, second] = works;
  expect((await answer(board, (await landingQuestionFor(board, first.id)).id)).status).toBe(200);
  return { second, question: await landingQuestionFor(board, second.id) };
}

/** 根に盤面が立てた解き手(登録の event が解き手の印を持つ子)と、その登録の event。 */
async function resolversOf(board: Tidepool, rootId: string): Promise<Array<{ id: string; registered: any }>> {
  const children = (await api(board.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.parent_id === rootId);
  const found = [];
  for (const { id } of children) {
    const registered = (await api(board.baseUrl, "GET", `/api/tasks/${id}/events`)).json.find((event: any) => event.kind === "task_registered");
    if (registered?.payload.resolver) found.push({ id, registered });
  }
  return found;
}

const statusOf = async (board: Tidepool, taskId: string) => (await api(board.baseUrl, "GET", `/api/tasks/${taskId}`)).json.status;

it("ローカル着地の merge が conflict すると、回答を拒んで盤面が解き手を立て、作業台は開かない", async () => {
  const workspace = await makeWorkspace("local-landing-resolver");
  t = await bootTidepool({ workspace });
  const { second, question } = await conflictingSecondLanding(t);
  const protectedSha = git(workspace.path, "rev-parse", "refs/heads/main");

  const refused = await answer(t, question.id);

  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain(
    `task/${second.id} does not merge cleanly into 'main', so the board raised a conflict resolver to merge main into task/${second.id}; ` +
      "this answer is refused. Answer `merge` again once the conflict resolver has finished. A conflict resolver is ",
  );
  const [resolver] = await resolversOf(t, second.id);
  expect(resolver!.registered).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver: { target: `task/${second.id}`, counterpart: "refs/heads/main" } } });
  expect(existsSync(workbenchPath(join(t.dir, "workspaces"), { workspace: workspace.name }, `task/${second.id}`))).toBe(false);
  expect(git(workspace.path, "rev-parse", "refs/heads/main")).toBe(protectedSha);
  expect((await landingQuestionFor(t, second.id))?.id).toBe(question.id);
});

it("解き手は進行中の merge と zdiff3 の印の付いた checkout で拾われる", async () => {
  const workspace = await makeWorkspace("local-landing-resolver-pickup");
  t = await bootTidepool({ workspace });
  const { second, question } = await conflictingSecondLanding(t);
  await answer(t, question.id);
  const [resolver] = await resolversOf(t, second.id);

  await vi.waitFor(async () => expect(await statusOf(t, resolver!.id)).toBe("in_progress"));

  const checkout = checkoutOf(t.db, resolver!.id);
  expect(git(checkout, "rev-parse", "MERGE_HEAD")).toBe(git(workspace.path, "rev-parse", "refs/heads/main"));
  expect(readFileSync(join(checkout, "feature.txt"), "utf8")).toContain("|||||||");
});

it("解き手が merge を解いて完了すると解決が task/<root> に帰り、盤面は自分で着地せず、答え直しの merge が着地する", async () => {
  const workspace = await makeWorkspace("local-landing-resolver-resolves");
  t = await bootTidepool({ workspace });
  const { second, question } = await conflictingSecondLanding(t);
  const protectedSha = git(workspace.path, "rev-parse", "refs/heads/main");
  await answer(t, question.id);
  const [resolver] = await resolversOf(t, second.id);
  await vi.waitFor(async () => expect(await statusOf(t, resolver!.id)).toBe("in_progress"));
  // ADR 0492 決定3: 解き手が生きている間の答え直しは、着地の門の待ちを言って拒まれる
  expect((await answer(t, question.id)).json.error).toContain(
    "cannot merge yet: 1 conflict resolver(s) on the branches this lands are unsettled; answer again once they have finished. A conflict resolver is ",
  );
  commitWork(checkoutOf(t.db, resolver!.id), "feature.txt", "from the first task\nfrom the second task\n");

  const completed = await completeViaMcp(t, resolver!.id);

  expect(completed.isError ?? false, JSON.stringify(completed)).toBe(false);
  await completeIntegrationReviews(t, resolver!.id);
  await vi.waitFor(() => expect(git(workspace.path, "show", `task/${second.id}:feature.txt`)).toBe("from the first task\nfrom the second task"));
  await t.clock.advance(HOUR);
  expect(git(workspace.path, "rev-parse", "refs/heads/main")).toBe(protectedSha);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${second.id}/events`)).json.filter(({ kind }: any) => kind === "local_merge_executed")).toEqual([]);
  expect((await landingQuestionFor(t, second.id))?.id).toBe(question.id);

  expect((await answer(t, question.id)).status).toBe(200);

  expect(git(workspace.path, "show", "main:feature.txt")).toBe("from the first task\nfrom the second task");
  expect(git(workspace.path, "rev-parse", "main^1")).toBe(protectedSha);
});
