import { afterEach, expect, it, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import type { IssueListItem } from "../src/github.js";
import type { AuthorityProfile } from "../src/registry.js";
import type { Task } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { api, bootTidepool, GIT_FIXTURE_TEST_TIMEOUT, HOUR, makeWorkspace, mcpClient, queueWork, type Tidepool } from "./harness.js";

// 盤面の GitHub の読みの verb(ADR 0450 決定1・2・3)の盤面境界。どの verb が面に出るかの交わりは role.test.ts の表、伏せた事実の spawn の
// 記録は adapter の seam(codex-worker.test.ts / claude-worker.test.ts)、伏せる理由の分類・1呼び出し1行の記録・一覧の並びは
// github-verbs-domain.test.ts が言う。
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

const DECLARED = "https://github.com/acme/widget.git";
const BOTH = ["gh_issue_list", "gh_issue_view"];
const READER: AuthorityProfile = { name: "reader", guidance: "", assignable_to: [], merge: "escalate", outward_ceiling: "read" };

/** 既定 agent(ScriptedWorker の id)が `request` を要求する盤面。pickup は purely-local の checkout で済ませ、拾った後に宣言を `repo` へ
 *  変える —— GitHub の repo を宣言した checkout の pickup は網に出るので、verb が読む今の宣言だけを差し替える。 */
async function boot({ request = BOTH, github }: { request?: string[]; github?: null } = {}) {
  const local = await makeWorkspace("widget");
  let current: WorkspaceConfig = local;
  t = await bootTidepool({
    resolveWorkspace: () => current,
    resolveAuthority: () => READER,
    agentAdmin: { list: () => [{ name: "fake-worker", githubVerbs: request } as AgentView] },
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


it("要求する agent の work task では一覧・閲覧が面に出て、要求しない agent の面には出ない", async () => {
  const declare = await boot();
  const client = await pickUp(declare, queueWork(t, "read issues"));
  expect(await toolNames(client)).toEqual(expect.arrayContaining(BOTH));
  await client.close();
  await t.stop();

  const bare = await boot({ request: [] });
  const other = await pickUp(bare, queueWork(t, "read nothing"));
  expect((await toolNames(other)).filter((name) => name.startsWith("gh_"))).toEqual([]);
  await other.close();
});

it("一覧と閲覧は宣言の repo を盤面の client で読み、呼び出しは get_current_task の history を増やさない", async () => {
  const declare = await boot();
  const task = queueWork(t, "read issues");
  const client = await pickUp(declare, task);
  const issue: IssueListItem = { number: 12, title: "parser bug", state: "open", url: "https://github.com/acme/widget/issues/12" };
  t.github.scriptIssueSearch([issue]);
  t.github.scriptIssue(12, { title: "parser bug", body: "steps", comments: ["more info"] });
  const history = async () => body(await client.callTool({ name: "get_current_task", arguments: {} })).history;
  const before = await history();

  const listed = await client.callTool({ name: "gh_issue_list", arguments: { search: "parser", state: "all" } });
  const viewed = await client.callTool({ name: "gh_issue_view", arguments: { number: 12 } });

  expect(body(listed)).toEqual({ issues: [issue] });
  expect(body(viewed)).toEqual({
    number: 12,
    title: "parser bug",
    state: "open",
    url: "https://github.com/acme/widget/issues/12",
    author: "octocat",
    body: "steps",
    comments: [{ id: "IC_12_0", author: "octocat", body: "more info" }],
  });
  expect(t.github.issueSearches).toEqual([{ repo: "acme/widget", query: { search: "parser", state: "all" } }]);
  expect(t.github.issueViews).toEqual([{ repo: "acme/widget", number: 12 }]);
  expect(await history()).toEqual(before);
  await client.close();
});

it("予算を超える一覧と閲覧は next で続き、続きを読み切ると全部が揃う(ADR 0195)", async () => {
  const declare = await boot();
  const client = await pickUp(declare, queueWork(t, "read many issues"));
  // 番号の降順(盤面が揃える並び —— github-verbs-domain.test.ts)で置き、ここは予算と続きだけを見る
  const issues: IssueListItem[] = Array.from({ length: 400 }, (_, i) => ({ number: 400 - i, title: `issue ${400 - i} ${"x".repeat(200)}`, state: "open", url: `https://github.com/acme/widget/issues/${400 - i}` }));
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
  expect(listed.items).toEqual(issues);
  expect(viewed.pages.length).toBeGreaterThan(1);
  expect(viewed.pages[0]).toMatchObject({ number: 7, title: "long thread", body: "the body" });
  expect(viewed.items.map((comment: { body: string }) => comment.body)).toEqual(comments);
});

it("無い番号の閲覧は拒否文で返って session は続き、agent に直せない GitHub の失敗は failure question を立てて session を回収する", async () => {
  const declare = await boot();
  const task = queueWork(t, "read issues");
  const client = await pickUp(declare, task);

  const missing = await client.callTool({ name: "gh_issue_view", arguments: { number: 9999 } });
  expect(missing.isError).toBe(true);
  expect((missing as any).content[0].text).not.toMatch(/^this session is over/);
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
