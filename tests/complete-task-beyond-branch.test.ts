import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { api, bootTidepool, callAsTask, checkoutOf, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, registerWork, type Tidepool, WORK_COMPLETION } from "./harness.js";

// ADR 0481 決定3・9: work の完了の門は、ブランチ外の作業を未 commit より先に判じ、当たった項目と直し方を名指して拒む —— 「uncommitted」とは言わない。
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

/** worker が task の checkout のタスクブランチに commit した走行中の work。 */
async function committedWork(name: string) {
  const ws = await makeWorkspace(name);
  const board = (t = await bootTidepool({ workspace: ws }));
  const task = await registerWork(board, "finish the work");
  await board.clock.advance(HOUR);
  const checkout = checkoutOf(board.db, task.id);
  commitWork(checkout, "work.txt", "work\n");
  return { board, task, checkout, branch: `task/${task.id}` };
}

const statusOf = async (board: Tidepool, taskId: string) => (await api(board.baseUrl, "GET", `/api/tasks/${taskId}`)).json.status;

it.each<[string, (checkout: string, branch: string) => string]>([
  [
    "detached HEAD に積んだ commit",
    (checkout) => {
      git(checkout, "checkout", "--quiet", "--detach");
      commitWork(checkout, "detached.txt", "detached work\n");
      return `HEAD is detached at ${git(checkout, "rev-parse", "HEAD")}`;
    },
  ],
  [
    "別のブランチに積んだ commit",
    (checkout) => {
      git(checkout, "checkout", "--quiet", "-b", "foo");
      commitWork(checkout, "foo.txt", "on foo\n");
      return `refs/heads/foo points at ${git(checkout, "rev-parse", "HEAD")}`;
    },
  ],
  [
    "stash の entry",
    (checkout) => {
      writeFileSync(join(checkout, "work.txt"), "stashed\n");
      git(checkout, "stash", "push", "--quiet");
      return "stash@{0} holds work";
    },
  ],
  [
    "merge の途中",
    (checkout, branch) => {
      git(checkout, "checkout", "--quiet", "-b", "side");
      commitWork(checkout, "work.txt", "side\n");
      git(checkout, "checkout", "--quiet", branch);
      commitWork(checkout, "work.txt", "mine\n");
      expect(() => git(checkout, "merge", "side")).toThrow();
      return "a `git merge` is in progress";
    },
  ],
])("%s を残した complete_task は、項目と直し方を名指して拒み、uncommitted と言わない", async (_, leave) => {
  const { board, task, checkout, branch } = await committedWork("complete-beyond-branch");
  const item = leave(checkout, branch);

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain(`your work is not all on your task branch ${branch}`);
  expect(res.content[0].text).toContain(`- ${item}`);
  expect(res.content[0].text).not.toContain("uncommitted");
  expect(await statusOf(board, task.id)).toBe("in_progress");
});

it.each<[string, (checkout: string) => void]>([
  ["tip と同じ commit の別のブランチ名", (checkout) => git(checkout, "checkout", "--quiet", "-b", "foo")],
  ["tip ちょうどの detached", (checkout) => git(checkout, "checkout", "--quiet", "--detach")],
  // ADR 0481 決定3: linked worktree を門で当てるかは #4496 の実測の後に #4507 が決める
  ["checkout の外の linked worktree", (checkout) => git(checkout, "worktree", "add", "--quiet", "--detach", join(checkout, "..", "linked"))],
])("%s の complete_task は通る", async (_, wander) => {
  const { board, task, checkout } = await committedWork("complete-beyond-branch-passes");
  wander(checkout);

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(res.isError ?? false).toBe(false);
  expect(await statusOf(board, task.id)).toBe("done");
});

it("判定の入力が読めない complete_task は、今の読めない checkout と同じ文で拒み、session は続く(ADR 0481 決定9)", async () => {
  const { board, task, checkout } = await committedWork("complete-beyond-branch-unreadable");
  git(checkout, "pack-refs", "--all");
  appendFileSync(join(checkout, ".git", "packed-refs"), "garbage\n");

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain(`the task checkout at ${checkout} cannot be read`);
  expect(res.content[0].text).toContain("Restore your task branch and call complete_task again, or escalate.");
  expect(board.containers.forceReclaims).toEqual([]);
  expect(await statusOf(board, task.id)).toBe("in_progress");
});
