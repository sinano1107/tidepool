import { readFileSync } from "node:fs";
import { afterAll, expect, it, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import { registerMetaReview } from "../src/meta-review.js";
import type { AuthorityProfile } from "../src/registry.js";
import { completeTask, getTask, listBoard, listChildren, poseProbe, registerTask, type Task } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { TERM_EXCEPTIONS, undefinedTerms } from "./board-term-check.js";
import {
  auditorRcaOn,
  bootTidepool,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  interviewExaminee,
  judgmentRepairTask,
  makeWorkspace,
  managementMcpClient,
  mcpClient,
  poseAccepted,
  queueWork,
  routingJudgmentRepairTask,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

/** 盤面の語の守り(ADR 0438 決定6)のうち tool の説明: buildMcpServer は private で読み手ごとに登録を変えるので、tools/list でしか描けない。
 *  Codex は同じ文を描く(ADR 0157)ので描画は1系統。読み手は #3977 の棚卸しの fixture で作る。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT, hookTimeout: GIT_FIXTURE_TEST_TIMEOUT });

type Listed = Awaited<ReturnType<Awaited<ReturnType<typeof mcpClient>>["listTools"]>>["tools"][number];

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

/** source の registerTool の名前 —— 描画と独立した分母(テスト3)。 */
const registeredNames = (file: string) => [...readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8").matchAll(/registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]!);

const variants = new Map<string, string>();
const worker = new Set<string>();
const management = new Set<string>();
let t: Tidepool;

const add = (variant: string, text: string) => {
  if (![...variants.values()].includes(text)) variants.set(variant, text);
};

async function render(names: Set<string>, reader: string, client: Awaited<ReturnType<typeof mcpClient>>) {
  try {
    for (const tool of (await client.listTools()).tools) {
      names.add(tool.name);
      add(`${reader}: ${tool.name}`, toolText(tool));
    }
  } finally {
    await client.close();
  }
}

/** 読み手を作って描く —— 2つのテストが同じ描画を読む(makeWorkspace は test の中でしか呼べない)。 */
let rendered: Promise<void> | undefined;
const renderAll = () => (rendered ??= renderReaders());

async function renderReaders() {
  const local = await makeWorkspace("widget");
  let current: WorkspaceConfig = local;
  // profile の読み手は Roster の節を持ち(list_agents / decompose の節を指す分岐)、reviewer と修理子の読み手は持たない
  const reader: AuthorityProfile = { name: "writer", guidance: "", assignable_to: ["*"], merge: "escalate", outward_ceiling: "external_write" };
  t = await bootTidepool({
    resolveWorkspace: () => current,
    resolveAuthority: () => reader,
    agentAdmin: { list: () => [{ name: "fake-worker", icon: "🦀", githubVerbs: ["gh_issue_list", "gh_issue_view", "gh_issue_create", "gh_issue_comment"] } as AgentView] },
    listAgents: () => [{ name: "deckhand", description: "General work agent" }],
  });
  const at = t.clock.now();
  const { db } = t;
  // GitHub の verb は拾った後に repo を宣言した task の面に出る(tests/github-verbs.test.ts と同じ形)
  const github = queueWork(t, "read issues");
  await t.clock.advance(HOUR);
  current = { ...local, repo: "https://github.com/acme/widget.git" };

  const work = registerTask(db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  const shipped = registerTask(db, { type: "work", title: "shipped", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  completeTask(db, shipped, WORK_COMPLETION, "reef-crab", at, "worker");
  const integration = listChildren(db, shipped.id).find((child) => child.type === "review")!;
  const interview = (fields = {}) =>
    registerTask(db, { type: "interview", title: "interview", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }], ...fields }, at, ...HUMAN_WEBUI);
  const root = interview({ evidence_task_ids: [work.id] });
  const posedRoot = interview();
  const probe = { title: "add a parser", probe: "write a parser", completion_criteria: "the parser works", rubric: "tests pass" };
  poseAccepted(db, posedRoot, probe, "auditor", at, "worker", "0".repeat(40));
  const audit = poseProbe(db, interview(), probe, "auditor", at, "worker", "0".repeat(40));
  const rca = auditorRcaOn(db, registerTask(db, { type: "work", title: "objected", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI), at);
  const memoryRepair = judgmentRepairTask(db, at, { rows: "both" });
  const routingRepair = routingJudgmentRepairTask(db, at);
  registerMetaReview(db, "memory", at);
  registerMetaReview(db, "routing", at);
  const metaReview = (subject: string) => getTask(db, listBoard(db).find((task) => task.meta_review_subject === subject && task.status === "todo")!.id)!;

  const readers: Array<[string, Task]> = [
    ["work", work],
    ["github", github],
    ["integration review", integration],
    ["interview root", root],
    ["posed interview root", posedRoot],
    ["examinee", interviewExaminee(db, at)],
    ["audit", audit],
    ["rca", rca],
    ["memory_repair", memoryRepair],
    ["routing_repair", routingRepair],
    ["memory meta-review", metaReview("memory")],
    ["routing meta-review", metaReview("routing")],
  ];
  for (const [name, task] of readers) await render(worker, name, await mcpClient(t.mcpBaseUrl, task.id));
  await render(management, "management", await managementMcpClient(t.baseUrl));
}

afterAll(() => t?.stop());

it("テスト3: 描画した tool の和は、worker MCP と management MCP に登録されたすべての tool を含む", async () => {
  await renderAll();
  expect(registeredNames("mcp.ts").filter((name) => !worker.has(name))).toEqual([]);
  expect(registeredNames("management-mcp.ts").filter((name) => !management.has(name))).toEqual([]);
});

it("テスト2: tool の文に出た盤面の語は、出所の定義を運ぶか例外の一覧に載る", async () => {
  await renderAll();
  const leaks = [...variants].flatMap(([variant, text]) => {
    const terms = undefinedTerms(text, TERM_EXCEPTIONS);
    return terms.length === 0 ? [] : [`${variant}: ${terms.join(", ")}`];
  });
  expect(leaks).toEqual([]);
});
