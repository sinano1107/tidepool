import { afterEach, expect, it, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import { type IssueListItem, PullRequestSearchError } from "../src/github.js";
import type { AuthorityProfile } from "../src/registry.js";
import { listChildren, registerTask, type Task } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { api, bootTidepool, completeViaMcp, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, makeWorkspace, mcpClient, questions, queueWork, RESPONSE_BUDGET_BYTES, readFollowingNext, type Tidepool } from "./harness.js";

// 盤面の GitHub の verb(ADR 0450 決定1・2・3)の盤面境界。どの操作が開くかの交わりは role.test.ts の表、伏せた事実の spawn の
// 記録は adapter の seam(codex-worker.test.ts / claude-worker.test.ts)、開いた操作を運ぶ verb の面・伏せる理由の分類・1呼び出し1行の記録
// (書き込みの行の欄)・一覧の並びは github-verbs-domain.test.ts が言う。ここの面は、agent の要求が tools/list に届く配線を言う。
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

const DECLARED = "https://github.com/acme/widget.git";
const READ_OPERATIONS = ["issue_list", "issue_view"];
const WRITE_OPERATIONS = ["issue_create", "issue_comment"];
const WRITES = ["gh_issue_create", "gh_issue_comment"];
const READER: AuthorityProfile = { name: "reader", guidance: "", assignable_to: [], merge: "escalate", outward_ceiling: "read" };
const WRITER: AuthorityProfile = { ...READER, name: "writer", outward_ceiling: "external_append" };

/** 既定 agent(ScriptedWorker の id、icon 🦀)が `request` を要求し、`profile` を持つ盤面。pickup は purely-local の checkout で済ませ、拾った後に
 *  宣言を `repo` へ変える —— GitHub の repo を宣言した checkout の pickup は網に出るので、verb が読む今の宣言だけを差し替える。 */
async function boot({ request = READ_OPERATIONS, github, profile = READER }: { request?: string[]; github?: null; profile?: AuthorityProfile } = {}) {
  const local = await makeWorkspace("widget");
  let current: WorkspaceConfig = local;
  t = await bootTidepool({
    resolveWorkspace: () => current,
    resolveAuthority: () => profile,
    agentAdmin: { list: () => [{ name: "fake-worker", icon: "🦀", githubOperations: request } as AgentView] },
    ...(github === null && { github }),
  });
  return (repo: string | null) => {
    current = { ...local, ...(repo !== null && { repo }) };
  };
}

/** `task` を拾わせ、宣言を `repo`(null は宣言無し)にして、その session の MCP client を開く。 */
async function pickUp(declare: (repo: string | null) => void, task: Task, repo: string | null = DECLARED) {
  await t.clock.advance(HOUR);
  expect(t.worker.started.map(({ id }) => id)).toContain(task.id);
  declare(repo);
  return mcpClient(t.mcpBaseUrl, task.id);
}

const toolNames = async (client: Awaited<ReturnType<typeof mcpClient>>) => (await client.listTools()).tools.map((tool) => tool.name);
const body = (result: unknown) => JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text);


it("worker の session の面には、開いた操作の verb だけが出る(ADR 0495 決定2)", async () => {
  const declare = await boot({ request: ["issue_list"] });
  const client = await pickUp(declare, queueWork(t, "read issues"));
  expect((await toolNames(client)).filter((name) => name.startsWith("gh_"))).toEqual(["gh_issue_list"]);
  await client.close();
  await t.stop();

  const bare = await boot({ request: [] });
  const other = await pickUp(bare, queueWork(t, "read nothing"));
  expect((await toolNames(other)).filter((name) => name.startsWith("gh_"))).toEqual([]);
  await other.close();
});

// 1つの verb が2つの操作を運ぶ初めての形 —— 欄も説明文も開いた操作の分だけ。面に無い欄を渡した呼び出しも欄を落とさず床まで届く
it("依存の追加を要求しない agent の gh_issue_create には blocked_by と blocking の欄も説明も出ず、渡せば要る操作を理由に拒まれる", async () => {
  const createTool = async (client: Awaited<ReturnType<typeof mcpClient>>) => (await client.listTools()).tools.find((tool) => tool.name === "gh_issue_create")!;
  const without = await pickUp(await boot({ request: WRITE_OPERATIONS, profile: WRITER }), queueWork(t, "file findings"));
  const closed = await createTool(without);
  expect(Object.keys(closed.inputSchema.properties!)).toEqual(["title", "body", "label"]);
  expect(closed.description).not.toMatch(/blocked_by|blocking/);
  const refused = await without.callTool({ name: "gh_issue_create", arguments: { title: "t", body: "b", blocked_by: [7] } });
  expect(refused.isError).toBe(true);
  expect((refused as any).content[0].text).toContain("need the GitHub operation dependency_add");
  await without.close();
  await t.stop();

  const client = await pickUp(await boot({ request: [...WRITE_OPERATIONS, "dependency_add"], profile: WRITER }), queueWork(t, "file findings"));
  const open = await createTool(client);
  expect(Object.keys(open.inputSchema.properties!)).toEqual(["title", "body", "label", "blocked_by", "blocking"]);
  expect(open.description).toMatch(/blocked_by.*blocking/);
  expect(open.description).toContain("An issue waits for another when work on it should not start until the other is closed; the board does not start its task until then.");
  await client.close();
});

// 宛先は宣言の repo に固定 —— 番号だけを受けるのは tool の欄の型なので、ここより下の seam には現れない
it.each(["blocked_by", "blocking"])("%s に他の repo の issue の URL を渡した起票は拒まれ、何も起票されずに session は続く", async (field) => {
  const client = await pickUp(await boot({ request: [...WRITE_OPERATIONS, "dependency_add"], profile: WRITER }), queueWork(t, "file findings"));

  const refused = await client.callTool({ name: "gh_issue_create", arguments: { title: "t", body: "b", [field]: ["https://github.com/other/repo/issues/7"] } });

  expect(refused.isError).toBe(true);
  expect((refused as any).content[0].text).toContain(field);
  expect(t.github.issueCreates).toEqual([]);
  expect((await client.callTool({ name: "get_current_task", arguments: {} })).isError).not.toBe(true);
  await client.close();
});

it("一覧と閲覧は宣言の repo を盤面の client で読み、呼び出しは get_current_task の history を増やさない", async () => {
  const declare = await boot({ request: [...READ_OPERATIONS, ...WRITE_OPERATIONS], profile: WRITER });
  const task = queueWork(t, "read issues");
  const client = await pickUp(declare, task);
  const issue = { number: 12, title: "parser bug", state: "open", url: "https://github.com/acme/widget/issues/12" } as const;
  t.github.scriptIssueSearch([{ ...issue, stateReason: null }]);
  t.github.scriptIssue(12, {
    title: "parser bug", body: "steps", author: "stranger", comments: [{ id: 404, body: "more info" }],
  });
  const posted = body(await client.callTool({ name: "gh_issue_comment", arguments: { number: 12, body: "worker note" } }));
  const history = async () => body(await client.callTool({ name: "get_current_task", arguments: {} })).history;
  const before = await history();

  const listed = await client.callTool({ name: "gh_issue_list", arguments: { search: "parser", state: "all" } });
  const viewed = await client.callTool({ name: "gh_issue_view", arguments: { number: 12 } });

  expect(body(listed)).toMatchObject({ issues: [issue] });
  expect(body(viewed)).toMatchObject({
    number: 12,
    title: "parser bug",
    state: "open",
    url: "https://github.com/acme/widget/issues/12",
    author: "stranger",
    body: "steps",
    title_heading: "title (written by stranger)",
    title_approval_warning: "not human-approved",
    body_heading: "body (written by stranger)",
    body_approval_warning: "not human-approved",
    comments: [
      { id: "IC_12_404", author: "maintainer", body: "more info", heading: "comment by maintainer" },
      {
        id: `IC_12_${posted.id}`, author: "tidepool-board[bot]", body: `worker note\n\n🦀 fake-worker · task ${task.id} · tidepool`,
        heading: `comment by fake-worker · task ${task.id} · GitHub verb`, approval_warning: "not human-approved",
      },
    ],
  });
  // toMatchObject は欄の不在を言わない —— 信頼できる書き手のコメントに警告が無いことはここで言う
  expect(body(viewed).comments[0]).not.toHaveProperty("approval_warning");
  expect(t.github.issueSearches).toEqual([{ repo: "acme/widget", query: { search: "parser", state: "all" } }]);
  expect(t.github.issueViews).toEqual([{ repo: "acme/widget", number: 12 }]);
  expect(await history()).toEqual(before);
  await client.close();
});

it("予算を超える一覧と閲覧は next で続き、続きを読み切ると全部が揃う(ADR 0195)", async () => {
  const declare = await boot();
  const client = await pickUp(declare, queueWork(t, "read many issues"));
  // 番号の降順(盤面が揃える並び —— github-verbs-domain.test.ts)で置き、ここは予算と続きだけを見る
  const issues: IssueListItem[] = Array.from({ length: 400 }, (_, i) => ({ number: 400 - i, title: `issue ${400 - i} ${"x".repeat(200)}`, state: "open", stateReason: null, url: `https://github.com/acme/widget/issues/${400 - i}` }));
  t.github.scriptIssueSearch(issues);
  const comments = Array.from({ length: 300 }, (_, i) => `comment ${i} ${"y".repeat(300)}`);
  t.github.scriptIssue(7, { title: "long thread", body: "the body", comments });
  const readAll = async (name: string, args: Record<string, unknown>, list: string) => {
    const pages: Array<Record<string, any>> = [];
    let page = body(await client.callTool({ name, arguments: args }));
    pages.push(page);
    while (page.next) {
      page = body(await client.callTool({ name, arguments: { next: page.next } }));
      pages.push(page);
    }
    return { pages, items: pages.flatMap((p) => p[list]) };
  };

  const listed = await readAll("gh_issue_list", { limit: 1000 }, "issues");
  const viewed = await readAll("gh_issue_view", { number: 7 }, "comments");

  expect(listed.pages.length).toBeGreaterThan(1);
  expect(listed.items.map((issue: IssueListItem) => issue.number)).toEqual(issues.map((issue) => issue.number));
  expect(viewed.pages.length).toBeGreaterThan(1);
  expect(viewed.pages[0]).toMatchObject({ number: 7, title: "long thread", body: "the body", body_heading: "body (written by maintainer)" });
  expect(viewed.items.map(({ body, heading }) => ({ body, heading }))).toEqual(comments.map((body) => ({ body, heading: "comment by maintainer" })));
});

it("無い番号の閲覧と PR を探す検索は拒否文で返って session は続き、agent に直せない GitHub の失敗は failure question を立てて session を回収する", async () => {
  const declare = await boot();
  const task = queueWork(t, "read issues");
  const client = await pickUp(declare, task);

  const missing = await client.callTool({ name: "gh_issue_view", arguments: { number: 9999 } });
  expect(missing.isError).toBe(true);
  expect((missing as any).content[0].text).not.toMatch(/^this session is over/);
  expect((await client.callTool({ name: "get_current_task", arguments: {} })).isError).not.toBe(true);

  t.github.scriptIssueListFailure(new PullRequestSearchError());
  const pullRequests = await client.callTool({ name: "gh_issue_list", arguments: { search: "is:pr 5058" } });
  expect(pullRequests.isError).toBe(true);
  expect((pullRequests as any).content[0].text).toBe("search cannot use is:pr or type:pr: this lists issues only, not pull requests");
  expect((await client.callTool({ name: "get_current_task", arguments: {} })).isError).not.toBe(true);

  t.github.scriptIssueListFailure(new Error("GitHub is down"));
  const down = await client.callTool({ name: "gh_issue_list", arguments: {} });
  expect(down.isError).toBe(true);
  expect((down as any).content[0].text).toMatch(/^this session is over/);
  const failure = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((row: any) => row.type === "question" && row.parent_id === task.id);
  expect(failure.title).toBe("gh_issue_list failed: read issues");
  await client.close();
});

// ADR 0442 決定4: 1つの session の回収は1回 —— GitHub を待つ間に並んだ呼び出しが両方落ちても、failure question は1枚
it("同じ session の読みが GitHub を待つ間に並んで両方落ちても、回収は1回で、どちらの応答も session が終わったことだけを言う", async () => {
  const declare = await boot();
  const task = queueWork(t, "read issues");
  const client = await pickUp(declare, task);
  let release!: () => void;
  t.github.scriptIssueGate(new Promise<void>((resolve) => (release = resolve)));
  t.github.scriptIssueFailure(new Error("GitHub is down"));

  const both = Promise.all([1, 2].map((number) => client.callTool({ name: "gh_issue_view", arguments: { number } })));
  await vi.waitFor(() => expect(t.github.issueViews).toHaveLength(2));
  release();

  for (const result of await both) expect((result as any).content[0].text).toMatch(/^this session is over/);
  const failures = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((row: any) => row.type === "question" && row.parent_id === task.id);
  expect(failures.map((row: any) => row.title)).toEqual(["gh_issue_view failed: read issues"]);
  await client.close();
});

// ADR 0450 決定2: 伏せた場面では面に出ず(説明も無い)、面を通らずに名指した呼び出しは床が拒んで session は続く。理由ごとの分類は
// github-verbs-domain.test.ts —— ここは盤面の材料(workspace の宣言・GitHub の client)が面と床に届く配線を、入力ごとに1つ言う
it.each([
  ["workspace に宣言の repo が無い", false],
  ["盤面に GitHub 身元が無い", true],
] as const)("%s session では GitHub の verb は面に出ず、直接の呼び出しは床で拒まれて session は続く", async (_, noIdentity) => {
  const declare = await boot(noIdentity ? { github: null } : {});
  const client = await pickUp(declare, queueWork(t, "read issues"), noIdentity ? DECLARED : null);
  const tools = (await client.listTools()).tools;
  expect(tools.map((tool) => tool.name).filter((name) => name.startsWith("gh_"))).toEqual([]);
  expect(JSON.stringify(tools)).not.toContain("gh issue");

  const direct = await client.callTool({ name: "gh_issue_list", arguments: {} });
  expect(direct.isError).toBe(true);
  expect((direct as any).content[0].text).toBe("gh_issue_list is not available in this session");
  expect((await client.callTool({ name: "get_current_task", arguments: {} })).isError).not.toBe(true);
  await client.close();
});

// ADR 0450 決定3: 書き込みは呼んだ時点で宣言の repo に出し、本文の末尾に agent と task の段落を足す。ラベルとメンションは書いたまま、件数の上限は無い
it("起票とコメントは宣言の repo に届き、本文の末尾に帰属の段落が付き、ラベルとメンションは書いたまま、何度でも通る", async () => {
  const declare = await boot({ request: WRITE_OPERATIONS, profile: WRITER });
  const task = queueWork(t, "file findings");
  const client = await pickUp(declare, task);
  t.github.scriptIssue(12, { title: "parser bug", body: "steps", comments: [] });
  const signed = (text: string) => `${text}\n\n🦀 fake-worker · task ${task.id} · tidepool`;

  const first = await client.callTool({ name: "gh_issue_create", arguments: { title: "flaky parser", body: "cc @octocat\n\n- steps", label: ["bug", "Help Wanted"] } });
  const second = await client.callTool({ name: "gh_issue_create", arguments: { title: "slow parser", body: "" } });
  const comments = [];
  for (const text of ["@octocat seen again", "and again"]) comments.push(await client.callTool({ name: "gh_issue_comment", arguments: { number: 12, body: text } }));

  expect(t.github.issueCreates).toEqual([
    { repo: "acme/widget", title: "flaky parser", body: signed("cc @octocat\n\n- steps"), label: ["bug", "Help Wanted"] },
    { repo: "acme/widget", title: "slow parser", body: signed(""), label: [] },
  ]);
  const [one, two] = [body(first), body(second)];
  expect(one).toEqual({ number: one.number, url: `https://github.com/acme/widget/issues/${one.number}` });
  expect(two.number).not.toBe(one.number);
  expect(t.github.issueComments.map((comment) => [comment.repo, comment.ref.number, comment.body])).toEqual([
    ["acme/widget", 12, signed("@octocat seen again")],
    ["acme/widget", 12, signed("and again")],
  ]);
  for (const comment of comments) expect(body(comment)).toEqual({ id: expect.any(Number), url: expect.stringMatching(/^https:\/\/github\.com\/acme\/widget\/issues\/12#issuecomment-\d+$/) });
  await client.close();
});

// ADR 0495 決定5: review の役の上限は external_append —— 担う agent の定義が要求し profile が届けば、範囲外の指摘を起票できる
it("書き込みを要求する agent が担う review は、profile が external_append に届けば起票とコメントが面に出て呼べる", async () => {
  const declare = await boot({ request: WRITE_OPERATIONS, profile: WRITER });
  const review = registerTask(
    t.db,
    { type: "review", title: "review the parser", purpose: "independent review", completion_criteria: "findings land", workspace: "widget", assignee: "fake-worker" },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
  const client = await pickUp(declare, review);

  expect(await toolNames(client)).toEqual(expect.arrayContaining(WRITES));
  const filed = await client.callTool({ name: "gh_issue_create", arguments: { title: "out of scope", body: "found while reviewing" } });
  expect(filed.isError).not.toBe(true);
  expect(t.github.issueCreates.map((issue) => issue.title)).toEqual(["out of scope"]);
  await client.close();
});

// ADR 0424 決定1: 直せる失敗(知らないラベル・無い番号・空の題)は拒否文で返って session は続き、issue は作られない。直せない失敗は回収
it("知らないラベル・無い番号・空の題は拒否文で返って何も書かれずに session は続き、agent に直せない起票の失敗は session を回収する", async () => {
  const declare = await boot({ request: WRITE_OPERATIONS, profile: WRITER });
  const task = queueWork(t, "file findings");
  const client = await pickUp(declare, task);

  for (const [name, args, refusal] of [
    ["gh_issue_create", { title: "t", body: "b", label: ["bug", "triage-me"] }, 'the repository has no label "triage-me"; no issue was created'],
    ["gh_issue_create", { title: "  ", body: "b" }, "title must not be blank"],
    ["gh_issue_comment", { number: 9999, body: "b" }, "issue #9999 does not exist in this repository"],
  ] as const) {
    const refused = await client.callTool({ name, arguments: args });
    expect(refused.isError).toBe(true);
    expect((refused as any).content[0].text).toBe(refusal);
  }
  expect(t.github.issueCreates).toEqual([]);
  expect(t.github.issueComments).toEqual([]);
  expect((await client.callTool({ name: "get_current_task", arguments: {} })).isError).not.toBe(true);

  t.github.scriptIssueCreateFailure(new Error("API rate limit exceeded"));
  const limited = await client.callTool({ name: "gh_issue_create", arguments: { title: "t", body: "b" } });
  expect((limited as any).content[0].text).toMatch(/^this session is over/);
  const failure = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((row: any) => row.type === "question" && row.parent_id === task.id);
  expect(failure.title).toBe("gh_issue_create failed: file findings");
  await client.close();
});

// GitHub は 65,536 字を超える本文を拒む(#3273 の実測)—— 帰属の段落を足した後で超えるなら、worker が使える字数を告げて拒む
it("帰属の段落を足すと GitHub の上限 65536 字を超える本文は、使える字数を告げて拒まれ、上限ちょうどは書かれる", async () => {
  const declare = await boot({ request: WRITE_OPERATIONS, profile: WRITER });
  const task = queueWork(t, "file findings");
  const client = await pickUp(declare, task);
  t.github.scriptIssue(12, { title: "parser bug", body: "steps", comments: [] });
  // 本文は ASCII で測る —— Worker MCP の要求の JSON は express の json() の既定 100 KB で切られ、6.5 万字の日本語は verb まで届かない
  const room = 65536 - [...`\n\n🦀 fake-worker · task ${task.id} · tidepool`].length;
  const refusal = `the body is too long: GitHub takes at most 65536 characters and the board appends ${65536 - room} characters naming you and this task, so pass at most ${room} characters`;

  for (const [name, args] of [
    ["gh_issue_create", { title: "t", body: "x".repeat(room + 1) }],
    ["gh_issue_comment", { number: 12, body: "x".repeat(room + 1) }],
  ] as const) {
    const refused = await client.callTool({ name, arguments: args });
    expect((refused as any).content[0].text).toBe(refusal);
  }
  expect(t.github.issueCreates).toEqual([]);
  expect(t.github.issueComments).toEqual([]);

  expect((await client.callTool({ name: "gh_issue_comment", arguments: { number: 12, body: "x".repeat(room) } })).isError).not.toBe(true);
  expect(t.github.issueComments).toHaveLength(1);
  await client.close();
});

// 書いたが gh の出力が読めなかった書き込みは失敗でない —— 回収せず、書いたことを worker に告げる(扉の unrecorded と同じ語)
it("書いたが gh の出力が読めない起票とコメントは、書いたことと番号が読めなかったことを返し、session は続く", async () => {
  const declare = await boot({ request: WRITE_OPERATIONS, profile: WRITER });
  const task = queueWork(t, "file findings");
  const client = await pickUp(declare, task);
  t.github.scriptIssue(12, { title: "parser bug", body: "steps", comments: [] });
  t.github.scriptUnreadWriteOutput();

  const created = await client.callTool({ name: "gh_issue_create", arguments: { title: "flaky parser", body: "steps" } });
  const commented = await client.callTool({ name: "gh_issue_comment", arguments: { number: 12, body: "seen again" } });

  expect(created.isError).not.toBe(true);
  expect(body(created)).toEqual({ unrecorded: "the issue was created, but the board could not read its number or URL from gh's output; do not file it again" });
  expect(commented.isError).not.toBe(true);
  expect(body(commented)).toEqual({ unrecorded: "the comment was posted to issue #12, but the board could not read its id or URL from gh's output; do not post it again" });
  expect(t.github.issueCreates).toHaveLength(1);
  expect(t.github.issueComments).toHaveLength(1);
  expect((await client.callTool({ name: "get_current_task", arguments: {} })).isError).not.toBe(true);
  expect((await api(t.baseUrl, "GET", "/api/tasks")).json.filter((row: any) => row.type === "question" && row.parent_id === task.id)).toEqual([]);
  await client.close();
});

it("コメント編集だけを開くと comment_id が必須で段を説明する", async () => {
  const client = await pickUp(await boot({ request: ["comment_edit:task"], profile: WRITER }), queueWork(t, "correct"));
  const tool = (await client.listTools()).tools.find(tool => tool.name === "gh_issue_comment")!;
  expect(tool.inputSchema.required).toContain("comment_id");
  expect(tool.description).toContain("comment_edit:task");
  await client.close();
});

it.each([
  ["dependency_add", ["number", "add_blocked_by", "add_blocking"], "dependency_add", "remove_blocking"],
  ["dependency_remove:task", ["number", "remove_blocked_by", "remove_blocking"], "dependency_remove:task", "add_blocking"],
] as const)("gh_issue_edit は %s だけを開いた session にその操作の欄と説明だけを出す", async (operation, fields, granted, hidden) => {
  const client = await pickUp(await boot({ request: [operation], profile: WRITER }), queueWork(t, "correct"));
  const tool = (await client.listTools()).tools.find((tool) => tool.name === "gh_issue_edit")!;
  expect(Object.keys(tool.inputSchema.properties!)).toEqual(fields);
  expect(tool.description).toContain(granted);
  if (operation === "dependency_add") expect(tool.description).toContain("An issue waits for another when work on it should not start until the other is closed; the board does not start its task until then.");
  expect(tool.description).not.toContain(hidden);
  expect(tool.description).not.toContain("issue_edit:");
  await client.close();
});

it("gh_issue_edit は直せる欄を持ち、説明が開いた段を名指す", async () => {
  const client = await pickUp(await boot({ request: ["issue_edit:agent"], profile: WRITER }), queueWork(t, "correct"));
  const tool = (await client.listTools()).tools.find((tool) => tool.name === "gh_issue_edit")!;
  expect(Object.keys(tool.inputSchema.properties!)).toEqual(["number", "title", "body", "add_label", "remove_label"]);
  expect(tool.description).toContain("issue_edit:agent");
  await client.close();
});

it("追記だけを開くと comment_id を伏せ、渡された編集を追記に変えない", async () => {
  const declare = await boot({ request: ["issue_comment"], profile: WRITER });
  const client = await pickUp(declare, queueWork(t, "append"));
  t.github.scriptIssue(12, { title: "bug", body: "steps", comments: [] });
  const tool = (await client.listTools()).tools.find(tool => tool.name === "gh_issue_comment")!;
  expect(tool.inputSchema.properties).not.toHaveProperty("comment_id");
  const result = await client.callTool({ name: "gh_issue_comment", arguments: { number: 12, body: "edit", comment_id: "IC_12_1" } });
  expect(result.isError).toBe(true);
  expect(t.github.issueComments).toEqual([]);
  await client.close();
});

/** verb で起票とコメントを1つずつ書き、呼んだ順に一覧の行として返す。 */
async function fileAndComment(client: Awaited<ReturnType<typeof mcpClient>>, task: Task, title: string) {
  const issue = body(await client.callTool({ name: "gh_issue_create", arguments: { title, body: "steps" } }));
  const comment = body(await client.callTool({ name: "gh_issue_comment", arguments: { number: issue.number, body: "more" } }));
  const on = { task_id: task.id, repo: "acme/widget", number: issue.number };
  return [{ ...on, kind: "issue", title, url: issue.url }, { ...on, kind: "comment", url: comment.url }];
}

// ADR 0450 決定7: どの呼び出しが載り、どの task のものを見るかの表は github-verbs-domain.test.ts が言う。ここは面に届くことを言う
it("task が書いた issue とコメントは、その session の get_current_task には出ず、後の session の get_current_task と人間の task 詳細に出て、history には出ない", async () => {
  const declare = await boot({ request: WRITE_OPERATIONS, profile: WRITER });
  const task = queueWork(t, "file findings");
  const first = await pickUp(declare, task);
  const writes = await fileAndComment(first, task, "parser bug");
  const before = body(await first.callTool({ name: "get_current_task", arguments: {} }));
  expect(before).not.toHaveProperty("github_writes");
  // GitHub の失敗で session を終え、retry で次の session に拾わせる(pickup は purely-local の checkout で)
  t.github.scriptIssueCreateFailure(new Error("GitHub is down"));
  await first.callTool({ name: "gh_issue_create", arguments: { title: "lost", body: "b" } });
  t.github.scriptIssueCreateFailure(null);
  await first.close();
  const failure = (await questions(t)).find((question) => question.parent_id === task.id);
  declare(null);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${failure.id}/answer`, { answers: ["retry"] })).status).toBe(200);
  const second = await pickUp(declare, task);
  const later = body(await second.callTool({ name: "get_current_task", arguments: {} }));
  expect(later.github_writes).toEqual(writes);
  expect(JSON.stringify(later.history)).not.toContain("parser bug");
  const now = await fileAndComment(second, task, "second session");
  expect(body(await second.callTool({ name: "get_current_task", arguments: {} })).github_writes).toEqual(writes);
  await second.close();

  const detail = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json;
  expect(detail.github_writes).toEqual([...writes, ...now].map((write) => ({ id: expect.any(Number), ...write })));
});

/** task を宣言の無い checkout で完了させ、立った完了時レビューを拾わせる。 */
async function completeIntoReview(declare: (repo: string | null) => void, task: Task) {
  declare(null);
  expect((await completeViaMcp(t, task.id)).isError).not.toBe(true);
  const review = listChildren(t.db, task.id).find(({ type }) => type === "review")!;
  return { review, client: await pickUp(declare, review) };
}

it("完了時レビューと、その修理タスクの get_current_task は、レビューされた task が書いた issue とコメントを載せる", async () => {
  const declare = await boot({ request: WRITE_OPERATIONS, profile: WRITER });
  const task = queueWork(t, "file findings");
  const worker = await pickUp(declare, task);
  const writes = await fileAndComment(worker, task, "parser bug");
  await worker.close();

  const { review, client } = await completeIntoReview(declare, task);
  expect(body(await client.callTool({ name: "get_current_task", arguments: {} })).github_writes).toEqual(writes);
  declare(null);
  const filed = await client.callTool({ name: "decompose", arguments: { reason: "a gap", children: [{ title: "fix", purpose: "p", completion_criteria: "c" }] } });
  expect(filed.isError).not.toBe(true);
  await client.close();

  const repair = await pickUp(declare, listChildren(t.db, review.id)[0]!);
  expect(body(await repair.callTool({ name: "get_current_task", arguments: {} })).github_writes).toEqual(writes);
  await repair.close();
});

it("書いたものの一覧が予算を超えると next で続き、親の history・一覧・task の history の順に、欠けも重複もなく揃う(ADR 0195)", async () => {
  const declare = await boot({ request: WRITE_OPERATIONS, profile: WRITER });
  const task = queueWork(t, "file many findings");
  const worker = await pickUp(declare, task);
  const lines = (who: string) => Array.from({ length: 5 }, (_, i) => `${who} ${i} ${"x".repeat(3_000)}`);
  for (const line of lines("work")) await worker.callTool({ name: "log_decision", arguments: { line } });
  const titles = Array.from({ length: 120 }, (_, i) => `finding ${i} ${"潮".repeat(200)}`);
  for (const title of titles) await worker.callTool({ name: "gh_issue_create", arguments: { title, body: "steps" } });
  await worker.close();
  const { client } = await completeIntoReview(declare, task);
  for (const line of lines("review")) await client.callTool({ name: "log_decision", arguments: { line } });

  const responses = await readFollowingNext(client, "get_current_task");

  for (const response of responses) expect(response.bytes).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES);
  const pages = responses.map(({ payload }) => payload);
  expect(pages.filter((page) => page.github_writes).length).toBeGreaterThan(1);
  expect(pages.flatMap((page) => page.github_writes ?? []).map((write) => write.title)).toEqual(titles);
  const decided = (entries: any[]) => entries.flatMap((entry) => (entry.decision?.includes("xxx") ? [entry.decision] : []));
  expect(decided(pages.flatMap((page) => page.parent?.history ?? []))).toEqual(lines("work"));
  expect(decided(pages.flatMap((page) => page.history))).toEqual(lines("review"));
  expect(pages.at(-1)).not.toHaveProperty("parent");
  expect(pages.at(-1)).not.toHaveProperty("github_writes");
  await client.close();
});
