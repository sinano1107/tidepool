import { afterEach, expect, it, vi } from "vitest";
import { boardRefWriter, type WorkspaceConfig } from "../src/workspace.js";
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
  SETUP_REF_WRITE,
  type Tidepool,
} from "./harness.js";
import { tempDir } from "./temp-dir.js";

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

it("拒まれた merge が立てた解き手はすぐ拾われ、MCP で解いて完了すると解決が task/<root> に帰り、盤面は自分で着地せず、答え直しの merge が着地する", async () => {
  const workspace = await makeWorkspace("local-landing-resolver-resolves");
  t = await bootTidepool({ workspace });
  const { second, question } = await conflictingSecondLanding(t);
  const protectedSha = git(workspace.path, "rev-parse", "refs/heads/main");
  expect((await answer(t, question.id)).status).toBe(409);
  const [resolver] = await resolversOf(t, second.id);
  // ADR 0119 決定2: 拒んだ回答が pickup を撃つ —— 毎時の poll を待たずに解き手の checkout が開く(時計は進めない)
  await vi.waitFor(async () => expect(await statusOf(t, resolver!.id)).toBe("in_progress"));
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

/** setup のみ: 名前の場所の `branch` に盤面の口を通して `file` の commit を足す —— worker の完了の門は人間しか書けない path を拒むので、門の外で置く。 */
async function commitThroughBoardRef(board: Tidepool, workspace: WorkspaceConfig, branch: string, file: string, body: string) {
  const scratch = await tempDir("tidepool-board-ref-commit-");
  git(scratch, "clone", "--quiet", "--branch", branch, workspace.path, ".");
  commitWork(scratch, file, body);
  git(workspace.path, "fetch", "--quiet", scratch, branch);
  const sha = git(workspace.path, "rev-parse", "FETCH_HEAD");
  boardRefWriter(board.db, workspace, SETUP_REF_WRITE)(`refs/heads/${branch}`, sha, () => git(workspace.path, "update-ref", `refs/heads/${branch}`, sha));
}

// ADR 0482 決定5・10: ローカル着地の `merge` 回答の conflict も根の解き手の口を通る —— 人間しか書けない path に当たれば解き手を立てず、作業台を開いて拒む
it("ローカル着地の merge 回答の conflict が人間しか書けない path に当たれば、解き手を立てず作業台を開いて回答を拒む", async () => {
  const workspace = await makeWorkspace("local-landing-resolver-human-only");
  t = await bootTidepool({ workspace });
  const { second, question } = await conflictingSecondLanding(t);
  await commitThroughBoardRef(t, workspace, `task/${second.id}`, ".mcp.json", '{"from": "the second task"}\n');
  await commitThroughBoardRef(t, workspace, "main", ".mcp.json", '{"from": "main"}\n');
  git(workspace.path, "read-tree", "-u", "--reset", "HEAD");

  const refused = await answer(t, question.id);

  expect(refused.status).toBe(409);
  expect(JSON.stringify(refused.json)).toContain(`task/${second.id} does not merge cleanly into 'main'. The board opened the workbench at `);
  expect(await resolversOf(t, second.id)).toEqual([]);
});
