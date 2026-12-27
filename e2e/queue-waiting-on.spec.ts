import { registerTask } from "../src/tasks.js";
import { HUMAN_WEBUI, humanDecomposeTaskViaWebui } from "../tests/harness.js";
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

  await page.getByRole("button", { name: "Board" }).click();
  await page.getByTitle(child.id).first().click();
  await expect(page.getByTestId("waiting-on")).toContainText("via acme/widget#48");
  await expect(page.getByTestId("waiting-on").getByTitle(parent.id)).toBeVisible();
});
