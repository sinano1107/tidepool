import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getTask, type Task } from "../src/tasks.js";
import { quarantineWorkspace, type WorkspaceConfig } from "../src/workspace.js";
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
  servedQuarantineQuestion,
  type Tidepool,
} from "./harness.js";
import { settleConflictingRepair, settleRepairNotMergedBack } from "./landing-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

// ADR 0492 決定4: 別の理由の Quarantine の受理は、資源の故障で届かなかった merge back を撃ち直し、conflict した書く先だけを飛ばして収束に残す。
// 受理の検査そのもの(作業台を開かない、名前の場所を動かさない)は landing-3 の domain 層が言う

/** 着地を待つ完了した根と、別の理由(token の失敗)で開いた workspace の Quarantine —— その下に、収束がまだ運んでいない修理を `settle` が置く。 */
async function quarantinedOverUndelivered(settle: (workspace: WorkspaceConfig, root: Task) => Promise<Task>) {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const root = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, root.id), "feature.txt", "finished\n");
  await completeViaMcp(t, root.id);
  await completeIntegrationReviews(t, root.id);
  const repair = await settle(workspace, getTask(t.db, root.id)!);
  quarantineWorkspace(t.db, workspace.name, new Error("GitHub token acquisition failed"), t.clock.now());
  const quarantine = await servedQuarantineQuestion(t, "workspace", workspace.name);
  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["repaired by hand"] });
  return { workspace, root, repair, quarantine, answer };
}

const receivers = async (target: string) => (await questions(t)).filter((q: any) => q.status === "todo" && q.question_merge_back_target === target);

it("受け手のいない merge back の conflict があっても受理は通り、受理が突く収束がその書く先に作業台の question を立てる", async () => {
  const { root, answer } = await quarantinedOverUndelivered((workspace, root) => settleConflictingRepair(t.db, t.clock, workspace, root));
  expect(await receivers(`task/${root.id}`)).toEqual([]);

  const answered = await answer();

  expect(answered.status).toBe(200);
  await vi.waitFor(async () => expect(await receivers(`task/${root.id}`)).toHaveLength(1));
});

it("撃ち直した merge back が資源の故障(書く先の ref の lock)で落ちれば受理は拒まれ、question は開いたまま内容は届かない", async () => {
  const { workspace, root, repair, quarantine, answer } = await quarantinedOverUndelivered((workspace, root) => settleRepairNotMergedBack(t.db, t.clock, workspace, root.id));
  writeFileSync(join(workspace.path, ".git", "refs", "heads", "task", `${root.id}.lock`), "");

  const answered = await answer();

  expect(answered).toMatchObject({ status: 409, json: { error: expect.stringContaining(`cannot lock ref 'refs/heads/task/${root.id}'`) } });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${quarantine.id}`)).json.status).toBe("todo");
  expect(() => git(workspace.path, "merge-base", "--is-ancestor", `task/${repair.id}`, `task/${root.id}`)).toThrow();
});
