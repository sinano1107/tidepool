import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  addTaskChange,
  api,
  bootTidepool,
  checkoutOf,
  completeIntegrationReviews,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  makeLandingWorkspace,
  mcpClient,
  questions,
  registerWork,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

// ADR 0535 のサーバー境界の写像(ADR 0107): 見張りが10分ごとに撃たれること、回答の扉が CI を読み直すこと、question が開いていても盤面が
// 止まらないこと。判定そのものは protected-branch-ci*.test.ts が言う。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const MINUTE = 60_000;
const TIP = "c".repeat(40);
const main = (verdict: string) => [{ sha: TIP, checks: [{ name: "test", verdict, runId: "201" }] }];
const ciQuestions = async () => (await questions(t)).filter((q: any) => q.question_quarantine_kind === "protectedBranchCi" && q.status === "todo");

it("保護ブランチが赤い間も pickup と緑の PR の無人 merge は進み、赤いままの回答は拒まれ、緑になってからの回答は通る", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace, resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }) });
  t.github.scriptProtectedBranchCommits(main("FAILURE"));
  const first = await registerWork(t, "ship while main is red");
  await t.clock.advance(HOUR);
  await vi.waitFor(async () => expect(await ciQuestions()).toHaveLength(1));
  expect(t.github.failedJobReruns).toEqual(["201"]);
  const [question] = await ciQuestions();

  addTaskChange(checkoutOf(t.db, first.id), first.id);
  const client = await mcpClient(t.mcpBaseUrl, first.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, first.id);
  await t.clock.advance(MINUTE);
  await vi.waitFor(() => expect(t.github.merged).toEqual([{ path: workspace.path, number: 1 }]));
  const second = await registerWork(t, "start while main is red");
  await t.clock.advance(HOUR);
  expect(t.worker.started.map(({ id }) => id)).toContain(second.id);
  expect((await ciQuestions()).map(({ id }: any) => id)).toEqual([question.id]);

  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired by hand"] });
  const refused = await answer();
  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain(`CI on main is still red on commit ${TIP}`);

  t.github.scriptProtectedBranchCommits(main("SUCCESS"));
  expect((await answer()).status).toBe(200);
  expect(await ciQuestions()).toEqual([]);
});
