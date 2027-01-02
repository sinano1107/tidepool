import { afterAll, expect, it, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import type { BoardSandboxVerb } from "../src/board-sandbox.js";
import { workerSpawnEnv } from "../src/claude-worker.js";
import { appendEvent } from "../src/events.js";
import type { AuthorityProfile } from "../src/registry.js";
import { registerTask } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { boardReaders, leaks, once, variantSet } from "./board-term-check.js";
import { BOARD_SANDBOX_VERBS, BROWSER_VERBS, bootTidepool, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, makeWorkspace, managementMcpClient, mcpClient, queueWork, type Tidepool, WORKER_SPAWNED } from "./harness.js";
import { finalVerbNames, registeredNames } from "./registered-names.js";

/** 盤面の語の守り(ADR 0438 決定6)のうち tool の説明: buildMcpServer は private で読み手ごとに登録を変えるので、tools/list でしか描けない。
 *  Codex は同じ文を描く(ADR 0157)ので描画は1系統。読み手は #3977 の棚卸しの fixture で作る。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT, hookTimeout: GIT_FIXTURE_TEST_TIMEOUT });

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Listed = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

/** tool 1つの文: 説明と、入力の欄の説明すべて —— 伏せれば一緒に消える単位(ADR 0438 決定3)。 */
function toolText(tool: Listed): string {
  const descriptions: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object")
      for (const [key, value] of Object.entries(node)) {
        if (key === "description" && typeof value === "string") descriptions.push(value);
        else walk(value);
      }
  };
  walk(tool.inputSchema);
  return [tool.description ?? "", ...descriptions].join("\n");
}

const { variants, rendered, add } = variantSet();
const workerDescriptions: { reader: string; name: string; description: string }[] = [];
const worker = new Set<string>();
const management = new Set<string>();
/** ADR 0467 決定4: Claude に遅らせない印(`_meta["anthropic/alwaysLoad"]`)が面の決まりと食い違う tool —— 読み手ごと。 */
const misMarked: string[] = [];
let t: Tidepool;

async function render(names: Set<string>, reader: string, client: Client) {
  try {
    for (const tool of (await client.listTools()).tools) {
      names.add(tool.name);
      if ((tool._meta?.["anthropic/alwaysLoad"] === true) !== (names === worker)) misMarked.push(`${reader}: ${tool.name}`);
      if (names === worker) workerDescriptions.push({ reader, name: tool.name, description: tool.description ?? "" });
      add(tool.name, `${reader}: ${tool.name}`, toolText(tool));
    }
  } finally {
    await client.close();
  }
}

const renderAll = once(async () => {
  const local = await makeWorkspace("widget");
  let current: WorkspaceConfig = local;
  // profile の読み手は Roster の節を持ち(list_agents / decompose の節を指す分岐)、reviewer と修理子の読み手は持たない
  const reader: AuthorityProfile = { name: "writer", guidance: "", assignable_to: ["*"], merge: "escalate", outward_ceiling: "external_write" };
  t = await bootTidepool({
    resolveWorkspace: () => current,
    resolveAuthority: () => reader,
    agentAdmin: { list: () => [{ name: "fake-worker", icon: "🦀", githubOperations: ["issue_list", "issue_view", "issue_create", "issue_comment", "dependency_add", "issue_edit:any"], boardSandbox: true } as AgentView] },
    listAgents: () => [{ name: "deckhand", description: "General work agent" }],
  });
  // GitHub の verb は拾った後に repo を宣言した task の面に出る(tests/github-verbs.test.ts と同じ形)
  const github = queueWork(t, "read issues");
  await t.clock.advance(HOUR);
  // 盤面の sandbox の verb は、pickup の検査に合格した spawn の記録がある session の面に出る
  const spawned = (board_sandbox_verbs: readonly BoardSandboxVerb[], taskId = github.id) => appendEvent(t.db, { taskId, actorId: t.worker.id, origin: "board", at: t.clock.now(), payload: { ...WORKER_SPAWNED, board_sandbox_verbs } });
  spawned(BOARD_SANDBOX_VERBS);
  current = { ...local, repo: "https://github.com/acme/widget.git" };
  for (const [name, task] of [["github", github] as const, ...boardReaders(t.db, t.clock.now())]) await render(worker, name, await mcpClient(t.mcpBaseUrl, task.id));
  // プログラムを起こせない session では、browser_act が checkout の代わりに見えるものを言う
  spawned(BROWSER_VERBS);
  await render(worker, "browser only", await mcpClient(t.mcpBaseUrl, github.id));
  spawned(BOARD_SANDBOX_VERBS);
  // review では、program_start が書けない checkout と書ける所を言う
  const review = registerTask(t.db, { type: "review", title: "look at the page", purpose: "p", completion_criteria: "c", assignee: "fake-worker" }, t.clock.now(), ...HUMAN_WEBUI);
  spawned(BOARD_SANDBOX_VERBS, review.id);
  await render(worker, "review with programs", await mcpClient(t.mcpBaseUrl, review.id));
  await render(management, "management", await managementMcpClient(t.baseUrl));
  await renderVerbResponses(github.id);
});

/** 定数から組む verb の応答と拒否の文(#3977 の spec)を、それを返す verb を呼んで描く。最後に呼ぶ —— 拾った task の session を解放する。 */
async function renderVerbResponses(slotTaskId: string) {
  const text = (result: any) => (result.content[0]?.text as string | undefined) ?? "";
  // 容器が空になるまで後始末は終わらない —— 解放の後も session は枠を握り、次の呼び出しは「session は終わった」で拒まれる
  t.containers.hold(slotTaskId);
  const worker = await mcpClient(t.mcpBaseUrl, slotTaskId);
  try {
    const escalated: any = await worker.callTool({ name: "escalate", arguments: { context: "c", questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] } });
    const notice = JSON.parse(text(escalated)).session_over;
    if (typeof notice === "string") add("verb response: session over notice", "escalate: session_over", notice);
    const refused: any = await worker.callTool({ name: "note", arguments: { body: "one more thought" } });
    if (refused.isError) add("verb response: session over refusal", "note after the session is over", text(refused));
  } finally {
    await worker.close();
  }
  const management = await managementMcpClient(t.baseUrl);
  try {
    const malformed: any = await management.callTool({ name: "list_board", arguments: { next: "not a next" } });
    if (malformed.isError) add("verb response: malformed next", "list_board with a malformed next", text(malformed));
  } finally {
    await management.close();
  }
}

afterAll(() => t?.stop());

it("テスト3: 描画した tool の和は、worker MCP と management MCP に登録されたすべての tool を含む", async () => {
  await renderAll();
  expect([...registeredNames("mcp.ts"), ...finalVerbNames()].filter((name) => !worker.has(name))).toEqual([]);
  expect(registeredNames("management-mcp.ts").filter((name) => !management.has(name))).toEqual([]);
});

it("テスト3: browser_act の文は program_start のある面と無い面を、program_start の文は checkout に書ける面と書けない面を、両方描く", async () => {
  await renderAll();
  const saying = (verb: string, text: string) => workerDescriptions.filter(({ name }) => name === verb).map(({ reader, description }) => [reader, description.includes(text)]);
  expect(saying("browser_act", "The board sandbox does not see your checkout")).toEqual([["github", false], ["browser only", true], ["review with programs", false]]);
  expect(saying("program_start", "Your checkout is read-only to them")).toEqual([["github", false], ["review with programs", true]]);
});

it("テスト3: 定数から組む verb の応答と拒否の文は、それを返す verb を呼んで1回以上描く", async () => {
  await renderAll();
  expect(["verb response: session over notice", "verb response: session over refusal", "verb response: malformed next"].filter((part) => !rendered.has(part))).toEqual([]);
});

it("テスト2: tool の文に出た盤面の語は、出所の定義を運ぶか例外の一覧に載る", async () => {
  await renderAll();
  expect(leaks(variants)).toEqual([]);
});

it("worker の tool の説明は、Claude worker の spawn が CLI に渡す説明の上限より短い —— 末尾の定義が切られない(#3977)", async () => {
  await renderAll();
  const cap = Number(workerSpawnEnv({ provider: "anthropic" } as Parameters<typeof workerSpawnEnv>[0], "/tmp", "/tmp", "/dev/null").CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH);
  expect(workerDescriptions
    .filter(({ description }) => description.length >= cap)
    .map(({ reader, name, description }) => ({ reader, name, length: description.length }))).toEqual([]);
});

it("worker MCP の最終 verb だけが、拒まれなければこの session が終わると説明する(ADR 0505)", async () => {
  await renderAll();
  const finalVerbs = new Set(finalVerbNames());
  // 2回の呼び出しで終わる verb(ADR 0551 決定3)は、2回目が終えると言う
  const sentence = /Unless the board refuses (this call, it|it, the second call) ends this session\./;
  expect(finalVerbs.size).toBeGreaterThan(0);
  expect(workerDescriptions
    .filter(({ name, description }) => sentence.test(description) !== finalVerbs.has(name))
    .map(({ reader, name }) => `${reader}: ${name}`)).toEqual([]);
});

it("worker MCP の tool はどの読み手でも anthropic/alwaysLoad: true を持ち、management MCP の tool は持たない(ADR 0467 決定2・4)", async () => {
  await renderAll();
  expect(misMarked).toEqual([]);
});
