import { stampTaskRecord } from "../src/workspace.js";
import { attachChild, completedWork, queuedForAutoMerge, settleReviews } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// Issue #2082: done の work の行に着地の状態の英語の札が出て、状態の無い行には出ない(ADR 0265 決定7)。
// 状態の導きは vitest の domain 層が言い、ここは欄から札の文言への配線だけ(ADR 0107)。
test("着地の状態を持つ done の work の行にだけ着地の札が出る", async ({ boot, page }) => {
  const t = await boot();
  // 完了時レビューが todo で残るので、どちらの木も盤面に残る
  const queued = queuedForAutoMerge(t.db, t.clock.now(), "tako");
  const unopened = completedWork(t.db, t.clock.now(), "tako");

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Board" }).click();
  await expect(page.getByTestId(`landing-state-${queued.id}`)).toHaveText("landing · auto-merge queue");
  await expect(page.getByTestId(`landing-state-${unopened.id}`)).toHaveCount(0);
});

// ADR 0549 決定2: 無人 merge のキューに残る理由は、待ちと失敗を読み分けられる文で出る。理由の種類ごとの導きは vitest の domain 層が言う
test("無人 merge のキューに残る PR の行と詳細に、待ちと失敗の理由が出る", async ({ boot, page, workspace }) => {
  const reef = await workspace("reef");
  const t = await boot({ workspace: reef });
  const queued = () => {
    const root = queuedForAutoMerge(t.db, t.clock.now(), "tako");
    stampTaskRecord(t.db, root.id, reef);
    return root;
  };
  const failing = queued();
  settleReviews(t.db, t.clock.now());
  t.github.scriptUnreadable(7);
  // こちらは完了時レビューが残り、着地の門を待つ
  const waiting = queued();
  await t.clock.advance(60 * 1000);
  // 全員が done の木は一覧から落ちる(#2137)ので、未決着の子を足す。次の tick までは最後の理由が残る
  attachChild(t, failing.id, "repair: ship it", "human");

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Board" }).click();
  await expect(page.getByTestId(`landing-wait-${waiting.id}`)).toHaveText("landing · waits for attached children or objections to settle");
  const failure = "landing · failing: the board cannot read the PR from GitHub";
  await expect(page.getByTestId(`landing-wait-${failing.id}`)).toHaveText(failure);

  await page.getByTitle(failing.id).first().click();
  await expect(page.getByTestId("detail-landing-wait")).toHaveText(failure);
});
