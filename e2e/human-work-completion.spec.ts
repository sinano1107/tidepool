import { api, registerWork } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// タスクブランチを持つ人間担当の work の完了(ADR 0374 決定1、ADR 0551 帰結): 完了の dialog は結論と確かめたことを必須にし、作業台があれば
// それを消すこと(spec #3273 text C4)を言う。タスクブランチの無い task は your-tasks-completion.spec.ts が持つ。
test("書き始めた人間担当の work の Done は、結論と確かめたことが必須の dialog と text C4 を出し、答える項目は空のまま完了できる", async ({ boot, workspace, page }) => {
  const t = await boot({ workspace: await workspace("e2e-human-work") });
  const started = await registerWork(t, "write it myself", undefined, "human");
  const path = (await api(t.baseUrl, "POST", `/api/tasks/${started.id}/start-work`, {})).json.path;

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();

  // aria-label に task id が入っているので exact match で行を1つに絞れる(#861)
  await page.getByRole("button", { name: `done ${started.id}`, exact: true }).click();
  await expect(page.getByRole("heading", { name: "Complete task" })).toBeVisible();
  await expect(page.getByText(`Completing deletes the workbench at ${path}, including ignored files.`)).toBeVisible();
  const done = page.getByRole("dialog").getByRole("button", { name: "Done" });
  await page.getByLabel("Conclusion").fill("written");
  await expect(done).toBeDisabled();
  await page.getByLabel(/^Checked/).fill("read it back\n\nran the build");
  await expect(done).toBeEnabled();
  await expect(page.getByLabel("dead_ends")).toHaveValue("");
  await done.click();
  await expect.poll(async () => (await api(t.baseUrl, "GET", `/api/tasks/${started.id}`)).json.status).toBe("done");
  // 1行が確かめたこと1件になる
  const { json: events } = await api(t.baseUrl, "GET", `/api/tasks/${started.id}/events`);
  expect(events.find(({ kind }: { kind: string }) => kind === "completion_reported").payload.completion).toEqual({
    conclusion: "written", checked: [{ check: "read it back" }, { check: "ran the build" }], not_done: [],
  });
});

// ADR 0374 決定2 / spec #3273 group C(Surfaces): 書き始めた人間担当の work の task の dialog は、作業台の在り処と、そこへ移るコマンドと
// clone の remote に足すコマンドを、写せる形で出す
test("書き始めた人間担当の work の task の dialog は作業台の在り処と cd・git remote add のコマンドを出す", async ({ boot, workspace, page }) => {
  const t = await boot({ workspace: await workspace("e2e-human-workbench") });
  const started = await registerWork(t, "write it myself", undefined, "human");
  const path = (await api(t.baseUrl, "POST", `/api/tasks/${started.id}/start-work`, {})).json.path;

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Board" }).click();
  await page.getByText("write it myself").click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(`workbench: ${path}`)).toBeVisible();
  for (const command of [`cd ${path}`, `git remote add <name> <ssh-host>:${path}`]) {
    await expect(dialog.getByText(command, { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: `copy ${command}` })).toBeVisible();
  }
});
