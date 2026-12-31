import { existsSync, renameSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteSideError } from "../src/github-auth.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { startGitHttpRemote } from "./git-http-remote.js";
import {
  addTaskChange, api, bootTidepool, checkoutOf, completeIntegrationReviews, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeLandingWorkspace, mcpClient, registerWork, type Tidepool, WORK_COMPLETION,
} from "./harness.js";

// ADR 0553 決定4 のサーバー境界: 着地が remote を待つ間、盤面が1分ごとに確かめ直すことと、その間も人間面が応答すること。撃ち直しと question の規則は
// landing-remote-failure.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const MINUTE = 60_000;

/** `arrange` の後に着地が1回落ちた、完了した根の id。 */
async function failedLanding(workspace: WorkspaceConfig, arrange: () => void) {
  t = await bootTidepool({ workspace, resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }) });
  const { id } = await registerWork(t, "ship it");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, id), id);
  arrange();
  const client = await mcpClient(t.mcpBaseUrl, id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, id);
  await vi.waitFor(async () => expect((await rootOf(id)).landing_wait).toMatchObject({ remote: { cause: expect.any(String) } }));
  return id;
}
const rootOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json;

it("push の宛先が落ちた根は、宛先が戻れば、1分ごとの確かめ直しが回答なしで着地させる", async () => {
  const { workspace } = await makeLandingWorkspace("recheck-lands");
  const id = await failedLanding(workspace, () => renameSync(workspace.head_repo, `${workspace.head_repo}.down`));

  renameSync(`${workspace.head_repo}.down`, workspace.head_repo);
  await t.clock.advance(MINUTE);

  await vi.waitFor(async () => expect((await rootOf(id)).pr_number).toBe(1));
  expect((await api(t.baseUrl, "GET", "/api/tasks")).json.filter((row: any) => row.question_pending_pr_promotion_task_id === id)).toEqual([]);
});

it("答えない remote を確かめ直す間も、人間面は応答する", async () => {
  const { workspace } = await makeLandingWorkspace("recheck-silent");
  const bare = workspace.repo!;
  const repo = await startGitHttpRemote(bare, "record");
  git(workspace.path, "remote", "set-url", "origin", repo);
  const id = await failedLanding({ ...workspace, repo }, () => t.github.scriptFindFailure(new RemoteSideError("HTTP 502: Bad Gateway")));

  writeFileSync(`${bare}.silent`, "");
  await t.clock.advance(MINUTE);
  await vi.waitFor(() => expect(existsSync(`${bare}.asked`)).toBe(true));

  // 代役は8秒答えずに持つ —— その間に答えが返る
  const asked = Date.now();
  expect(await rootOf(id)).toMatchObject({ pr_number: null, landing_wait: { remote: { cause: "HTTP 502: Bad Gateway" } } });
  expect(Date.now() - asked).toBeLessThan(4_000);
});
