import { DeletionConfirmationRequiredError } from "../src/registry-write.js";
import { WorkspaceConfirmationRequiredError } from "../src/workspace-create.js";
import { api } from "../tests/harness.js";
import { expect, test, workspaceList } from "./fixtures.js";

// Issue #208 で昇格した恒久 smoke。目次 → 各セクション → レコード → Edit → Cancel、
// unavailable の見え方と未保存破棄ガードを実ブラウザで通す。

const WORKSPACES = [
  {
    name: "tidepool",
    repo: "github.com/masaki/tidepool",
    branch: "main",
    notes: "a clone of the registry's repository",
    protected: true,
    protectionReason: "registry_repository",
  },
  { name: "sandbox", path: "/home/masaki/sandbox", notes: "" },
];

const AGENTS = [
  {
    name: "reef-crab",
    version: "1",
    authority: "implementer",
    provider: "anthropic",
    description: "implementation work",
    icon: "🦀",
    skills: ["@workspace", "docs:*"],
    systemPrompt: "Prefers small commits.",
  },
  {
    name: "anemone",
    version: "1",
    authority: "reviewer",
    provider: "anthropic",
    description: "review only",
    icon: "🪸",
    skills: ["@workspace"],
  },
];

const PROFILES = [
  {
    name: "implementer",
    guidance: "full read/write in assigned workspaces",
    assignable_to: ["reef-crab"],

    merge: "escalate",
    outward_ceiling: "read",
  },
  {
    name: "reviewer",
    guidance: "read-only",
    assignable_to: ["*"],

    merge: "external",
    outward_ceiling: "read",
  },
];

/* eslint-disable @typescript-eslint/no-explicit-any */
const seams = {
  workspaceAdmin: { list: () => workspaceList(WORKSPACES) as any },
  agentAdmin: {
    list: () => AGENTS as any,
    authorityProfiles: () => ["implementer", "reviewer"],
  },
  profileAdmin: { list: () => PROFILES as any },
  hostSkills: async () => ["review", "docs"],
} as any;

test("index → section → record → edit → cancel", async ({ boot, page }) => {
  const scriptRequests: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "script") scriptRequests.push(request.url());
  });
  const t = await boot(seams);
  const boardOrigin = new URL(t.baseUrl).origin;
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();

  // level 1: 4 行の目次。各行が現在値の要約を持つ
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.getByTestId("settings-section-board")).toBeVisible();
  await expect(page.getByTestId("settings-section-workspaces")).toContainText("2 · 1 protected");
  await expect(page.getByTestId("settings-section-agents")).toContainText("2 agents");
  await expect(page.getByTestId("settings-section-profiles")).toContainText("2 profiles");
  expect(scriptRequests.filter((url) => new URL(url).origin !== boardOrigin)).toEqual([]);

  // 閲覧が主: 目次に入力部品は一切無い
  expect(await page.locator("input, select, textarea").count()).toBe(0);

  // level 2: Agents
  await page.getByTestId("settings-section-agents").click();
  await expect(page.getByRole("heading", { name: "Agents" })).toBeVisible();
  await expect(page.getByTestId("settings-record-agents-reef-crab")).toBeVisible();
  expect(await page.locator("input, select, textarea").count()).toBe(0);

  // level 3: 1 レコード。閲覧表示のみで入力部品は無い
  await page.getByTestId("settings-record-agents-reef-crab").click();
  await expect(page.getByRole("heading", { name: "reef-crab" })).toBeVisible();
  await expect(page.getByText("implementation work")).toBeVisible();
  await expect(page.getByText("Prefers small commits.")).toBeVisible();
  await expect(page.getByText("board default").first()).toBeVisible(); // 盤面に既定ティアが無い(ADR 0410 決定1)
  await expect(page.getByText("docs:*")).toBeVisible();
  expect(await page.locator("input, select, textarea").count()).toBe(0);

  // Edit → 編集フォーム。Save は未変更なので不活性、Cancel は常時
  await page.getByRole("button", { name: "Edit" }).click();
  const save = page.getByRole("button", { name: "Save changes — commits to the registry" });
  await expect(save).toBeDisabled();
  await page.getByLabel("Description").fill("implementation work, edited");
  await expect(save).toBeEnabled();

  // Cancel は明示的な破棄なので確認を挟まず閲覧に戻る(確認は「別カード/画面/タブへ
  // 移る」経路だけ — 決定4)
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: "Edit" })).toBeVisible();
  expect(await page.locator("input, select, textarea").count()).toBe(0);

  // 戻る導線
  await page.getByRole("button", { name: "Agents" }).first().click();
  await expect(page.getByRole("heading", { name: "Agents" })).toBeVisible();
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByTestId("settings-section-workspaces")).toBeVisible();
});

test("workspace record shows origin, protection and the add form behind Add", async ({ boot, page }) => {
  const t = await boot(seams);
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-workspaces").click();

  // Add は作成フォームを開く(常時開放の作成フォームは廃止)
  expect(await page.locator("input, select, textarea").count()).toBe(0);
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("button", { name: "Add workspace — commits to the registry" })).toBeDisabled();
  await page.getByRole("button", { name: "Close" }).click();
  expect(await page.locator("input, select, textarea").count()).toBe(0);

  // レコード: repo · branch と protected の読み取り表示
  await page.getByTestId("settings-record-workspaces-tidepool").click();
  await expect(page.getByText("github.com/masaki/tidepool · main")).toBeVisible();
  await expect(page.getByText("protected", { exact: true }).first()).toBeVisible();
  expect(await page.locator("input, select, textarea").count()).toBe(0);
});

test("状態の label の切り替えは repo を宣言した workspace にだけ出て、説明を添え、確認なしに保存され、読み直しても残る", async ({ boot, page }) => {
  let declared: Array<{ name: string }> = WORKSPACES;
  const updates: unknown[] = [];
  const t = await boot({
    ...seams,
    workspaceAdmin: {
      list: () => workspaceList(declared) as any,
      update: async (input: any) => {
        updates.push(input);
        declared = declared.map((ws) => (ws.name === input.name ? { ...ws, ...input } : ws));
      },
    },
  });
  const open = async (name: string) => {
    await page.goto(t.baseUrl);
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByTestId("settings-section-workspaces").click();
    await page.getByTestId(`settings-record-workspaces-${name}`).click();
  };

  await open("sandbox");
  await page.getByRole("button", { name: "Edit" }).click();
  await expect(page.getByLabel("Notes")).toBeVisible();
  await expect(page.getByText("state labels")).toHaveCount(0);

  await open("tidepool");
  await expect(page.getByText("the board puts no state labels on issues")).toBeVisible();
  await page.getByRole("button", { name: "Edit" }).click();
  const toggle = page.locator("label", { hasText: "state labels" }).getByRole("switch");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  for (const said of ["public repository", "agents' names", "when they are running", "waited for a human", "GitHub Actions"]) {
    await expect(page.getByTestId("state-labels-note")).toContainText(said);
  }
  await toggle.click();
  await page.getByRole("button", { name: "Save — commits to the registry" }).click();
  const on = page.getByText("the board puts state labels on delegated issues");
  await expect(on).toBeVisible();
  // 危険な値の確認の旗(`confirm`)は付かない
  expect(updates).toEqual([{ name: "tidepool", notes: "a clone of the registry's repository", issue_state_labels: true }]);

  await open("tidepool");
  await expect(on).toBeVisible();
});

test("任意のサイトの取得の切り替えは引き受けるものを添え、入れる時だけ確認を通して保存され、外す時は確認なしに保存される", async ({ boot, page }) => {
  let declared: Array<{ name: string }> = WORKSPACES;
  const updates: unknown[] = [];
  const t = await boot({
    ...seams,
    workspaceAdmin: {
      list: () => workspaceList(declared) as any,
      update: async (input: any) => {
        if (input.web_fetch_any_site && !input.confirm) throw new WorkspaceConfirmationRequiredError(input.name, ["web_fetch_any_site_set"]);
        updates.push(input);
        declared = declared.map((ws) => (ws.name === input.name ? { ...ws, ...input } : ws));
      },
    },
  });
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-workspaces").click();
  await page.getByTestId("settings-record-workspaces-sandbox").click();
  const off = page.getByText("the web fetch tool opens only the allowed domains");
  const toggle = page.locator("label", { hasText: "fetch any site" }).getByRole("switch");
  const save = page.getByRole("button", { name: "Save — commits to the registry" });
  await expect(off).toBeVisible();

  await page.getByRole("button", { name: "Edit" }).click();
  for (const said of ["send this workspace's content out in a URL", "https services on this host or your tailnet", "no effect on Codex"]) {
    await expect(page.getByTestId("fetch-any-site-note")).toContainText(said);
  }
  await toggle.click();
  await save.click();
  await expect(page.getByRole("dialog")).toContainText("can send this workspace's content out in a URL");
  await page.getByRole("button", { name: "Save anyway" }).click();
  await expect(page.getByText("the web fetch tool may open any site")).toBeVisible();

  await page.getByRole("button", { name: "Edit" }).click();
  await toggle.click();
  await save.click();
  await expect(off).toBeVisible();
  expect(updates).toEqual([
    { name: "sandbox", notes: "", web_fetch_any_site: true, confirm: true },
    { name: "sandbox", notes: "", web_fetch_any_site: false },
  ]);
});

test("workspace を消した後、状態の label が残る issue と手で外す必要を、閉じるまで見せる", async ({ boot, page }) => {
  let labelled = {};
  const t = await boot({
    ...seams,
    workspaceAdmin: {
      list: () => workspaceList(WORKSPACES) as any,
      delete: async () => ({ checkout: "/mnt/workspaces/sandbox", ...labelled }),
    },
  });
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-workspaces").click();
  const remove = async () => {
    await page.getByTestId("settings-record-workspaces-sandbox").click();
    await page.getByRole("button", { name: "Delete workspace" }).click();
    await expect(page.getByRole("heading", { name: "Workspaces" })).toBeVisible();
  };
  const notice = page.getByRole("dialog");

  await remove();
  await expect(page.getByText("checkout remains at /mnt/workspaces/sandbox")).toBeVisible();
  await expect(notice).toHaveCount(0);

  labelled = { labelled_issues: [{ issue_repo: "masaki/tidepool", number: 7 }, { issue_repo: "masaki/tidepool", number: 12 }] };
  await remove();
  await expect(notice).toContainText("may still be on these issues");
  await expect(notice).toContainText("Remove them by hand");
  await expect(notice.getByRole("listitem")).toHaveText(["masaki/tidepool#7", "masaki/tidepool#12"]);
  await notice.getByRole("button", { name: "Close" }).click();
  await expect(notice).toHaveCount(0);
});

test("workspace の削除が走っている間は背景を押しても確認が閉じず、終われば label の残る issue を見せる", async ({ boot, page }) => {
  let finish!: () => void;
  const running = new Promise<void>((resolve) => { finish = resolve; });
  const t = await boot({
    ...seams,
    workspaceAdmin: {
      list: () => workspaceList(WORKSPACES) as any,
      delete: async ({ name, confirm }: any) => {
        if (!confirm) throw new DeletionConfirmationRequiredError("workspace", name, []);
        await running;
        return { checkout: "/mnt/workspaces/sandbox", labelled_issues: [{ issue_repo: "masaki/tidepool", number: 7 }] };
      },
    },
  });
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-workspaces").click();
  await page.getByTestId("settings-record-workspaces-sandbox").click();
  await page.getByRole("button", { name: "Delete workspace" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await page.mouse.click(5, 5);
  await expect(dialog).toContainText("Delete this workspace?");

  finish();
  const notice = dialog.filter({ hasText: "may still be on these issues" });
  await expect(notice.getByRole("listitem")).toHaveText(["masaki/tidepool#7"]);
});

test("profile record renders tags and the wildcard", async ({ boot, page }) => {
  const t = await boot(seams);
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-profiles").click();
  await page.getByTestId("settings-record-profiles-reviewer").click();
  await expect(page.getByText("read-only")).toBeVisible();
  await expect(page.getByText("* — any agent")).toBeVisible();
  await expect(page.getByText("merge authority", { exact: true })).toBeVisible();
});

test("a new profile cannot be added until the merge dial is chosen (ADR 0079: 省略の口を UI にも作らない)", async ({ boot, page }) => {
  const t = await boot({ ...seams, profileAdmin: { list: () => PROFILES as any, create: async () => {} } } as any);
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-profiles").click();
  await page.getByRole("button", { name: "Add" }).click();

  const add = page.getByRole("button", { name: "Add authority profile — commits to the registry" });
  await page
    .getByPlaceholder("letters, digits, - _ . — becomes authority/<name>.yaml, not renameable later")
    .fill("cautious");
  await page.getByPlaceholder("how an agent carrying this authority should act").fill("ask first");
  await page.getByLabel("Outward ceiling").selectOption("external_append");
  // 名前も guidance も埋まっているのに、ダイヤル未選択のままでは保存できない
  await expect(add).toBeDisabled();

  await page.getByLabel("Merge authority").selectOption("external");
  await expect(add).toBeEnabled();
});

test("an unreachable registry says so on the index, not behind a lie", async ({ boot, page }) => {
  const t = await boot(); // seam 無し → registry 未設定
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByTestId("settings-section-workspaces")).toContainText("no registry configured");
  await page.getByTestId("settings-section-workspaces").click();
  await expect(page.getByText(/no registry configured on this board/)).toBeVisible();
  // Add は出さない
  await expect(page.getByRole("button", { name: "Add" })).toHaveCount(0);
});

test("a tab switch with unsaved changes asks first", async ({ boot, page }) => {
  const t = await boot(seams);
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-profiles").click();
  await page.getByTestId("settings-record-profiles-implementer").click();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByPlaceholder("how an agent carrying this authority should act").fill("changed");

  await page.getByRole("button", { name: "Queue" }).click();
  await expect(page.getByText("Discard unsaved changes?")).toBeVisible();
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expect(page.getByRole("heading", { name: "implementer" })).toBeVisible();

  await page.getByRole("button", { name: "Queue" }).click();
  await page.getByRole("button", { name: "Discard" }).click();
  await expect(page.getByRole("heading", { name: "implementer" })).toHaveCount(0);
});

// Keep editing のあとも編集は開いたまま — そこから画面内を移る経路が
// もう一度きちんと訊きにくるか(editing が孤児にならないか)
test("keep editing leaves the slot intact for the next move", async ({ boot, page }) => {
  const t = await boot(seams);
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-profiles").click();
  await page.getByTestId("settings-record-profiles-implementer").click();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByPlaceholder("how an agent carrying this authority should act").fill("changed");

  // 1回目: タブ切替を止める
  await page.getByRole("button", { name: "Queue" }).click();
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expect(page.getByPlaceholder("how an agent carrying this authority should act")).toHaveValue("changed");

  // 2回目: 画面内の「戻る」も同じように訊いてくる
  await page.getByRole("button", { name: "Authority Profiles" }).first().click();
  await expect(page.getByText("Discard unsaved changes?")).toBeVisible();
  await page.getByRole("button", { name: "Keep editing" }).click();

  // 3回目: 破棄すると一覧へ抜け、編集スロットは空になっている
  await page.getByRole("button", { name: "Authority Profiles" }).first().click();
  await page.getByRole("button", { name: "Discard" }).click();
  await expect(page.getByRole("heading", { name: "Authority Profiles" })).toBeVisible();
  expect(await page.locator("input, select, textarea").count()).toBe(0);

  // スロットが空なので、次のタブ切替はもう訊かない
  await page.getByRole("button", { name: "Queue" }).click();
  await expect(page.getByText("Discard unsaved changes?")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Authority Profiles" })).toHaveCount(0);
});

test("settings で取り分の残し方を選んで保存でき、awake は実際の Quiet hours を言う", async ({ boot, page }) => {
  const t = await boot();
  await api(t.baseUrl, "POST", "/api/settings/quiet-hours", { start: "22:30", end: "06:15" });
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-board").click();
  await page.getByText("provider pace", { exact: true }).locator("..").getByRole("button", { name: "Edit" }).click();

  const session = page.getByRole("group", { name: "keep my share of anthropic session" });
  await expect(session.getByRole("button", { name: "always" })).toHaveAttribute("aria-pressed", "true");
  await session.getByRole("button", { name: "awake" }).click();
  await expect(page.getByText("in quiet hours (22:30–06:15)", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Save provider pace" }).click();

  // 保存の後は読み取り表示に戻り、選んだ値の説明が残る
  await expect(session).toHaveCount(0);
  await expect(page.getByText("in quiet hours (22:30–06:15)", { exact: false })).toBeVisible();
  expect((await api(t.baseUrl, "GET", "/api/settings/human-shares")).json.shares).toEqual([
    { provider: "anthropic", window: "session", kept: "awake" },
    { provider: "openai", window: "primary", kept: "always" },
  ]);
});

test("ペースの保存が一部だけ失敗したら、編集を開いたまま下書きを残し、次の Save は保存されなかった分だけを送る", async ({ boot, page }) => {
  const t = await boot();
  let refuse = true;
  await page.route("**/api/settings/human-shares", (route) =>
    route.request().method() === "POST" && refuse ? route.fulfill({ status: 500, json: { error: "disk full" } }) : route.fallback());
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-board").click();
  await page.getByText("provider pace", { exact: true }).locator("..").getByRole("button", { name: "Edit" }).click();
  const never = page.getByRole("group", { name: "keep my share of anthropic session" }).getByRole("button", { name: "never" });
  await never.click();
  await page.getByLabel("anthropic · week").fill("33");
  const save = page.getByRole("button", { name: "Save provider pace" });
  await save.click();
  await expect(page.getByText("provider pace save failed")).toBeVisible();
  await expect(save).toBeEnabled();
  await expect(never).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("anthropic · week")).toHaveValue("33");

  refuse = false;
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
  });
  await save.click();
  await expect(save).toHaveCount(0);
  expect(posts).toEqual(["/api/settings/human-shares"]);
});
