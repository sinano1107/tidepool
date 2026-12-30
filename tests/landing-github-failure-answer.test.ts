import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerQuarantine } from "../src/quarantine.js";
import { issueRepoOf } from "../src/tasks.js";
import {
  addTaskChange, api, bootTidepool, checkoutOf, completeIntegrationReviews, GIT_FIXTURE_TEST_TIMEOUT, HOUR, makeLandingWorkspace, mcpClient, registerWork, servedQuarantineQuestion,
  type Tidepool, WORK_COMPLETION,
} from "./harness.js";

// ADR 0549 決定3 のサーバー境界の写像(ADR 0107): 回答の扉が PR を読み直すことだけを言う。計測と閉じ方は landing-github-failure-question.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const MINUTE = 60_000;
const answer = (id: string) => api(t.baseUrl, "POST", `/api/tasks/${id}/answer`, { answers: ["repaired by hand"] });

it("PR をまだ読めなければ回答は原因つきで拒まれ、読めるようになれば受理される", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace, resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }) });
  const work = await registerWork(t, "ship while GitHub is down");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, work.id), work.id);
  const client = await mcpClient(t.mcpBaseUrl, work.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, work.id);
  await vi.waitFor(() => expect(t.github.requests).toHaveLength(1));
  t.github.scriptCiStatus("pending");
  t.github.scriptUnreadable(1);
  t.github.scriptStateReadFailure(1, new Error("HTTP 502: Bad Gateway"));
  const repo = issueRepoOf(workspace)!;
  await vi.waitFor(async () => {
    await t.clock.advance(MINUTE);
    expect(await servedQuarantineQuestion(t, "prReadFailure", repo)).toBeDefined();
  });
  const question = await servedQuarantineQuestion(t, "prReadFailure", repo);

  const refused = await answer(question.id);
  expect(refused.status).toBe(409);
  expect(refused.json.error).toBe(`the board still cannot read PR #1 of ${repo}: HTTP 502: Bad Gateway`);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("todo");

  t.github.scriptStateReadFailure(1, null);
  expect((await answer(question.id)).status).toBe(200);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("done");
});

it("読むべき PR がもう無ければ、回答は受理される", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  registerQuarantine(t.db, "prReadFailure", "acme/widget", "GitHub was down before the board restarted.", t.clock.now());
  const question = await servedQuarantineQuestion(t, "prReadFailure", "acme/widget");

  expect((await answer(question.id)).status).toBe(200);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("done");
});
