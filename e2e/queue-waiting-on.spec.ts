import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { executionSettingsFor } from "../src/execution-setting.js";
import { openQuarantineQuestion, registerQuarantine } from "../src/quarantine.js";
import { getTask, recordPrOpened, registerResolver, registerTask, type Task } from "../src/tasks.js";
import { reportProviderUsage } from "../src/throttle.js";
import { commitWork, completeOnTaskBranch, DROPPED_ROOT, git, HOUR, HUMAN_WEBUI, humanDecomposeTaskViaWebui, recordTaskBranchCreated, registerWork, seedTaskBranch, settleReviews, type Tidepool } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

/** ADR 0528 決定8: 待っている行は、何を待っているかと、その相手が盤面に task として載っているかを言う。 */
test("依存を待つ根の行と詳細に、待っている相手が見える", async ({ boot, page }) => {
  const t = await boot({ workspace: { name: "reef", path: "/fake/path", repo: "acme/widget" } });
  const issueRoot = (github_issue_number: number, assignee?: string) => {
    t.github.scriptIssue(github_issue_number, { title: `issue ${github_issue_number}`, body: "b", comments: [] });
    return registerTask(t.db, { type: "work", workspace: "reef", github_issue_number, issue_repo: "acme/widget", assignee }, t.clock.now(), ...HUMAN_WEBUI);
  };
  issueRoot(1);
  const waiting = issueRoot(49);
  issueRoot(50, "human");
  t.github.scriptWaitingOn(49, [{ kind: "issue", repo: "acme/widget", number: 1 }, { kind: "issue", repo: "acme/other", number: 2 }, { kind: "unreadable" }]);
  t.github.scriptWaitingOn(50, [{ kind: "issue", repo: "acme/widget", number: 1 }]);

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  await expect(page.getByText("skipped · waits for acme/widget#1 (todo), acme/other#2 (no task on the board), 1 issue the board cannot read")).toBeVisible();
  await expect(page.getByText("waits for acme/widget#1 (todo)", { exact: true })).toBeVisible();

  // 待つ行はもう一度押しても走らない —— ↑ の一言は、行と同じ理由を言う
  await page.getByRole("button", { name: "↑", exact: true }).nth(1).click();
  await expect(page.getByText("moved to front")).toBeVisible();
  await expect(page.getByText("skipped · waits for acme/widget#1 (todo)")).toHaveCount(2);
  await expect(page.getByText("reordered only")).toHaveCount(0);

  await page.getByRole("button", { name: "Board" }).click();
  await page.getByTitle(waiting.id).first().click();
  await expect(page.getByTestId("waiting-on")).toHaveCount(3);
  await expect(page.getByTestId("waiting-on").first()).toContainText("waits for acme/widget#1 (todo)");
});

/** ADR 0553 決定3: workspace の fetch が remote を待つ行と詳細は、いつから・なぜ待つかを言う。いつ待ちになるかは vitest が言う。 */
test("workspace の remote を待つ行と詳細に、いつからかと最新の原因が見える", async ({ boot, page, workspace }) => {
  const local = await workspace("reef");
  const repo = "/nonexistent/reef.git";
  git(local.path, "remote", "add", "origin", repo);
  const t = await boot({ workspace: { ...local, repo } });
  const { id } = await registerWork(t, "ship");

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  await expect(page.getByText(/^skipped · the workspace cannot be fetched from \/nonexistent\/reef\.git since .+: `git ls-remote` failed/)).toBeVisible();

  await page.getByRole("button", { name: "Board" }).click();
  await page.getByTitle(id).first().click();
  await expect(page.getByTestId("waiting-on")).toContainText("Waits for the workspace's remote: the board has failed to fetch from /nonexistent/reef.git since");
});

/** ADR 0528 決定4: 祖先から下った待ちは、どの祖先の issue から来たかまで言う。 */
test("親の issue の依存を待つ子の行と詳細に、その親の issue と task が見える", async ({ boot, page }) => {
  const t = await boot({ workspace: { name: "reef", path: "/fake/path", repo: "acme/widget" } });
  t.github.scriptIssue(48, { title: "the plan", body: "b", comments: [] });
  const parent = registerTask(t.db, { type: "work", workspace: "reef", github_issue_number: 48, issue_repo: "acme/widget" }, t.clock.now(), ...HUMAN_WEBUI);
  const child = humanDecomposeTaskViaWebui(t.db, parent, { reason: "split", children: [{ title: "part", purpose: "p", completion_criteria: "c" }] }, t.clock.now())[0]!;
  t.github.scriptWaitingOn(48, [{ kind: "issue", repo: "acme/widget", number: 1 }]);

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  await expect(page.getByText("skipped · waits for acme/widget#1 (no task on the board) via acme/widget#48")).toBeVisible();

  // 理由を持つ blocked の親は、もう一度押しても走らない —— ↑ の一言は、その理由を言う(ADR 0543 決定6)
  await page.getByRole("button", { name: "↑", exact: true }).first().click();
  await expect(page.getByText("blocked · waits for acme/widget#1 (no task on the board)", { exact: true })).toBeVisible();
  await expect(page.getByText("reordered only")).toHaveCount(0);

  await page.getByRole("button", { name: "Board" }).click();
  await page.getByTitle(child.id).first().click();
  await expect(page.getByTestId("waiting-on")).toContainText("via acme/widget#48");
  await expect(page.getByTestId("waiting-on").getByTitle(parent.id)).toBeVisible();
});

/** ADR 0543 決定3 / ADR 0413 決定3: 塞ぐ根と依存の両方を待つ行は、両方を根から言う。詳細は出口まで言う。 */
test("打ち切った根に塞がれ、依存も待つ行と詳細に、両方の理由が見える", async ({ boot, page }) => {
  const t = await boot({ workspace: { name: "reef", path: "/fake/path", repo: "acme/widget" } });
  const now = t.clock.now();
  const root = registerTask(t.db, { type: "work", workspace: "reef", title: "ship", purpose: "p", completion_criteria: "c" }, now, ...HUMAN_WEBUI);
  recordTaskBranchCreated(t.db, root.id);
  recordPrOpened(t.db, completeOnTaskBranch(t.db, root, "deckhand", now), 1, "a".repeat(40), now, undefined, undefined);
  const repair = registerTask(t.db, { type: "work", title: "repair", purpose: "p", completion_criteria: "c", parent_id: root.id }, now, ...HUMAN_WEBUI);
  t.github.scriptIssue(49, { title: "part", body: "b", comments: [] });
  t.github.scriptWaitingOn(49, [{ kind: "issue", repo: "acme/widget", number: 1 }]);
  const child = registerTask(t.db, { type: "work", workspace: "reef", github_issue_number: 49, issue_repo: "acme/widget", parent_id: repair.id, decompose_reason: "split" }, now, ...HUMAN_WEBUI);
  appendEvent(t.db, { taskId: root.id, actorId: HUMAN_ACTOR_ID, origin: "webui", payload: DROPPED_ROOT, at: now });

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  await expect(page.getByText("skipped · root dropped, waits for acme/widget#1 (no task on the board)")).toBeVisible();

  await page.getByRole("button", { name: "Board" }).click();
  await page.getByTitle(child.id).first().click();
  await expect(page.getByTestId("waiting-on")).toHaveCount(2);
  await expect(page.getByTestId("waiting-on").first()).toContainText("was dropped with PR #1 left as it was. Answer the question about the work that appeared under it");
  await expect(page.getByTestId("waiting-on").first().getByTitle(root.id)).toBeVisible();
  await expect(page.getByTestId("waiting-on").last()).toContainText("waits for acme/widget#1");
});

/** ADR 0543 決定6: path の重なる相手を待つ解き手は、どの相手が先かを言う。 */
test("path が重なる根と先の解き手を待つ解き手の行と詳細に、待っている相手が見える", async ({ boot, page, workspace }) => {
  const reef = await workspace("reef");
  const t = await boot({ workspace: reef });
  const now = t.clock.now();
  /** `file` を変えた task/<root> を持つ、完了した根。 */
  const root = (title: string) => {
    const task = registerTask(t.db, { type: "work", workspace: "reef", title, purpose: "p", completion_criteria: "c" }, now, ...HUMAN_WEBUI);
    seedTaskBranch(t.db, reef, task.id, "main");
    git(reef.path, "checkout", "--quiet", `task/${task.id}`);
    commitWork(reef.path, "shared.txt", `${title}\n`);
    git(reef.path, "checkout", "--quiet", "main");
    completeOnTaskBranch(t.db, task, "deckhand", now);
    settleReviews(t.db, now);
    return getTask(t.db, task.id)!;
  };
  const resolverOf = (owner: Task) =>
    registerResolver(t.db, owner, { mark: { target: `task/${owner.id}`, counterpart: "refs/heads/main" }, conflicted: ["shared.txt"], prNumber: null }, now)!;
  const [first, second] = [resolverOf(root("first")), resolverOf(root("second"))];
  const landing = root("landing");
  recordPrOpened(t.db, landing, 7, git(reef.path, "rev-parse", `task/${landing.id}`), now, { merge: "auto_if_ci_green" }, undefined);

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  await expect(page.getByText("skipped · overlaps #7 (landing first)", { exact: true })).toBeVisible();
  await expect(page.getByText(`skipped · overlaps #7 (landing first), overlaps resolver ${first.id.slice(0, 8)} (goes first)`)).toBeVisible();

  await page.getByRole("button", { name: "Board" }).click();
  await page.getByTitle(second.id).first().click();
  await expect(page.getByTestId("waiting-on")).toHaveCount(2);
  await expect(page.getByTestId("waiting-on").first()).toContainText("Waits for PR #7 of");
  await expect(page.getByTestId("waiting-on").first().getByTitle(landing.id)).toBeVisible();
  await expect(page.getByTestId("waiting-on").last().getByTitle(first.id)).toBeVisible();
});

/** ADR 0543 決定4: 使える実行設定が全部外れた行は、Provider ごとの理由を or で繋いで言い、狭い画面でも全部読める。ほかの理由も並べば、or の道を括る。 */
test("Provider が2つとも外れた行と詳細に、どちらの理由も or で見え、375px の幅でも切れない", async ({ boot, page }) => {
  let t: Tidepool | undefined;
  t = await boot({ taskExecutionCandidates: (task, leaveOut) => executionSettingsFor(t!.db, { provider: ["anthropic", "openai"] }, task, leaveOut) });
  const now = t.clock.now();
  const task = registerTask(t.db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c", tier: "standard", assignee: "crab" }, now, ...HUMAN_WEBUI);
  const resetsAt = new Date(now.getTime() + 2 * HOUR);
  const report = { plan: null, cliVersion: null, observedAt: now };
  reportProviderUsage(t.db, { ...report, provider: "anthropic", status: "unobservable", windows: [] });
  reportProviderUsage(t.db, { ...report, provider: "openai", status: "observed", windows: [{ window: "primary", model: null, usedPercent: 100, durationMs: 5 * HOUR, resetsAt }] });

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  // 時刻は画面の時間帯で出る
  const opens = await page.evaluate((iso) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }), resetsAt.toISOString());
  const reasons = `anthropic usage cannot be read, or openai opens ${opens}`;
  const label = page.getByText(`skipped · ${reasons}`, { exact: true });
  await expect(label).toBeVisible();
  expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const row = await page.locator(".tp-queue-item").filter({ has: label }).evaluate((el) => ({ right: el.getBoundingClientRect().right, overflows: el.scrollWidth > el.clientWidth }));
  expect(row.overflows).toBe(false);
  expect(row.right).toBeLessThanOrEqual(375);

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole("button", { name: "Board" }).click();
  await page.getByTitle(task.id).first().click();
  await expect(page.getByTestId("waiting-on")).toHaveText(`Runs once any one of these is over: ${reasons}.`);

  // ほかの理由も並ぶ行は、or の道を括る —— 括らないと、ほかの理由もどれか1つでよいと読める
  registerQuarantine(t.db, "agent", "crab", "no profile", now);
  const question = openQuarantineQuestion(t.db, "agent", "crab")!.id;
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  await expect(page.getByText(`skipped · agent crab is stopped (question ${question.slice(0, 8)} needs an answer), (${reasons})`, { exact: true })).toBeVisible();
});

/** ADR 0543 決定2・5: 資源の停止で外れた行は、資源の名前と答えるべき question を言う。 */
test("止まった workspace と agent の行と詳細に、資源の名前と答える question が見える", async ({ boot, page }) => {
  const t = await boot({ workspace: { name: "reef", path: "/fake/path" } });
  const now = t.clock.now();
  const task = registerTask(t.db, { type: "work", workspace: "reef", assignee: "deckhand", title: "ship", purpose: "p", completion_criteria: "c" }, now, ...HUMAN_WEBUI);
  registerQuarantine(t.db, "workspace", "reef", "tree rule failed", now);
  registerQuarantine(t.db, "agent", "deckhand", "no profile", now);
  const [workspace, agent] = [openQuarantineQuestion(t.db, "workspace", "reef")!.id, openQuarantineQuestion(t.db, "agent", "deckhand")!.id];

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  await expect(
    page.getByText(
      `skipped · workspace reef is stopped (question ${workspace.slice(0, 8)} needs an answer), agent deckhand is stopped (question ${agent.slice(0, 8)} needs an answer)`,
    ),
  ).toBeVisible();

  await page.getByRole("button", { name: "Board" }).click();
  await page.getByTitle(task.id).first().click();
  await expect(page.getByTestId("waiting-on")).toHaveCount(2);
  await expect(page.getByTestId("waiting-on").first()).toContainText("workspace reef is stopped");
  await expect(page.getByTestId("waiting-on").first().getByTitle(workspace)).toBeVisible();
  await expect(page.getByTestId("waiting-on").last().getByTitle(agent)).toBeVisible();
});
