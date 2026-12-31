import { networkDestination, RemoteSideError } from "../src/github-auth.js";
import { getTask, recordPrOpened, registerTask } from "../src/tasks.js";
import { recordHeadRepo, stampTaskRecord } from "../src/workspace.js";
import {
  announceAndFoldHeadRepo, api, attachChild, checkoutTaskBranch, commitWork, completedWork, completeOnTaskBranch, git, HUMAN_WEBUI, queuedForAutoMerge, registerWork, settleReviews,
} from "../tests/harness.js";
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

// ADR 0553 決定3 / #5732: 着地が remote を待つ根の行と詳細に、いつからか・最新の原因の1行目が出る。いつ待ちになるか、原因が何を言うかは vitest の domain 層が言う
test("着地が remote を待つ根の行と詳細に、PR の有無によらず remote の待ちが出る", async ({ boot, page, workspace }) => {
  const [local, origin, fork] = [await workspace("reef"), await workspace("origin"), await workspace("fork")];
  git(local.path, "remote", "add", "origin", origin.path);
  git(local.path, "remote", "add", "head-repo", fork.path);
  git(local.path, "update-ref", "refs/remotes/origin/main", "main");
  const reef = { ...local, repo: origin.path, head_repo: fork.path };
  const t = await boot({ workspace: reef, resolveAuthority: () => ({ name: "standard", guidance: "", merge: "external", outward_ceiling: "read" }) });
  announceAndFoldHeadRepo(t.db, reef, reef.head_repo);
  const finished = (file: string) => {
    const { id } = registerTask(t.db, { type: "work", title: `ship ${file}`, purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
    checkoutTaskBranch(t.db, reef, id, "main");
    commitWork(reef.path, file, "ready\n");
    git(reef.path, "checkout", "main");
    completeOnTaskBranch(t.db, getTask(t.db, id)!, "tako", t.clock.now());
    settleReviews(t.db, t.clock.now());
    return getTask(t.db, id)!;
  };
  const unopened = finished("unopened.txt");
  // こちらの PR は、まだ push していない内容が待つ
  const opened = finished("opened.txt");
  recordPrOpened(t.db, opened, 7, git(reef.path, "rev-parse", "main"), t.clock.now(), { merge: "external" }, undefined);
  recordHeadRepo(t.db, opened.id, networkDestination(fork.path, reef.path));
  t.github.scriptFindFailure(new RemoteSideError("HTTP 502: Bad Gateway\nsecond line"));
  // 登録が収束を突く。着地の門は未決着の子で閉じるので、一覧に残すための子は、待ちになった後に足す
  await registerWork(t, "unrelated", undefined, "human");
  for (const { id } of [unopened, opened]) {
    await expect.poll(async () => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json.landing_wait?.remote?.cause).toContain("HTTP 502");
    attachChild(t, id, "follow-up", "human");
  }

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Board" }).click();
  const waits = /waits for the remote, which has not let the landing through since .+: HTTP 502: Bad Gateway$/;
  await expect(page.getByTestId(`landing-wait-${unopened.id}`)).toHaveText(new RegExp(`^landing · ${waits.source}`));
  await expect(page.getByTestId(`landing-wait-${opened.id}`)).toHaveText(waits);

  await page.getByTitle(unopened.id).first().click();
  await expect(page.getByTestId("detail-landing-wait")).toHaveText(waits);
});
