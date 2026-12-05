import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Cause } from "../src/cause.js";
import { BOARD_WRITE_LANGUAGE_RULE } from "../src/mcp.js";
import { completeAudit, listExaminees, pickupTask, poseProbe, registerTask } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { FakeAttributionClient } from "./fakes.js";
import {
  api,
  auditorRcaOn,
  bootTidepool,
  completeIntegrationReviews,
  completeViaMcp,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  initWorkspaceCheckout,
  loggedEntry,
  managementMcpClient,
  mcpClient,
  memoryEntries,
  POSED_HEAD,
  propose,
  registerWork,
  runNow,
  type Tidepool,
} from "./harness.js";

/** RCA の起草 verb `propose_from_material`(spec #615 B / issue #616)のサーバ境界。kind・宛先・出所・scope の
 *  導出は domain 層(tests/propose-from-material.test.ts)が言う(ADR 0107 決定3)。ここが言うのは author の
 *  解決、settings の一覧(HTTP / 管理MCP)の写像、戻り値の tool 結果への写像、拒否の tool error への写像だけ。 */
let t: Tidepool;
afterEach(() => t?.stop());

/** 起草は親の task の記録が今の宣言と一致する workspace にだけ書く(ADR 0435 決定1)—— 書けた結果の写像を言う盤面は、記録を書く pickup を
 *  通る本物の checkout `charts` を宣言する。checkout は test ごとに作る —— 盤面ごとに家が違い、名前の場所には最初に使った家の印が付く(ADR 0436 決定3)。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
let charts: WorkspaceConfig;
beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "tidepool-charts-"));
  const path = join(root, "charts");
  mkdirSync(path);
  charts = await initWorkspaceCheckout(path, "charts");
  return () => rm(root, { recursive: true, force: true });
});

const body = (result: any) => JSON.parse(result.content[0].text);

interface Objected {
  title: string;
  cause: Cause;
  /** agent が登録した task(decompose と同じ登録者の形)。省略 = 人間が登録。 */
  registrant?: string;
}

/** task ごとに cause を台本にしたエントリを1つ作り、1つの triage session で全エントリに異議を commit する。 */
async function objectedTasks(attributionClient: FakeAttributionClient, specs: Objected[]): Promise<any[]> {
  const made = [];
  for (const spec of specs) {
    const task = spec.registrant
      ? registerTask(t.db, { type: "work", title: spec.title, purpose: "p", completion_criteria: "c", workspace: "charts" }, t.clock.now(), spec.registrant, "worker")
      : await registerWork(t, spec.title, "charts");
    await t.clock.advance(HOUR);
    const entry = await loggedEntry(t, task.id, `${spec.title}: decided as ${spec.cause}`);
    await completeViaMcp(t, task.id);
    await completeIntegrationReviews(t, task.id);
    attributionClient.scriptJudgment(entry.id, { cause: spec.cause, evidence: `scripted ${spec.cause}` });
    made.push({ task, entry });
  }
  await api(t.baseUrl, "POST", "/api/triage/start");
  for (const { entry } of made) await api(t.baseUrl, "POST", "/api/triage/objection", { entry_id: entry.id, comment: "redo it" });
  await api(t.baseUrl, "POST", "/api/triage/close");
  const tasks = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  return made.map((m) => ({ ...m, kids: tasks.filter((x: any) => x.parent_id === m.task.id) }));
}

it("capability の異議エントリに self RCA が propose すると、author = rca + RCA の agent で載り、tool 結果に entry id と event id が載る", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient, workspace: charts });
  const [{ entry, kids }]: any[] = await objectedTasks(attributionClient, [{ title: "capable", cause: "capability" }]);
  const self = kids.find((x: any) => x.title === "rca (self): capable");
  await runNow(t, self.id);

  const result = await propose(t, self.id, { material_id: entry.id });

  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  const returned = body(result);
  expect(returned).toEqual({ memory_entry_id: expect.any(Number), event_id: expect.any(Number) });
  expect(await memoryEntries(t)).toEqual([expect.objectContaining({ id: returned.memory_entry_id, author: { activity: "rca", name: t.worker.id } })]);
});

it("propose_from_material の説明は、段の定義の置き場の規則を段が何かの半文と続けて載せ(#3973)、as knowledge の届き方を木の語なしで言う(ADR 0449 決定3)", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient, workspace: charts });
  const [{ kids }]: any[] = await objectedTasks(attributionClient, [{ title: "capable", cause: "capability" }]);
  const self = kids.find((x: any) => x.title === "rca (self): capable");
  await runNow(t, self.id);
  const worker = await mcpClient(t.mcpBaseUrl, self.id);
  try {
    const tool = (await worker.listTools()).tools.find((x) => x.name === "propose_from_material")!;
    expect(tool.description).toContain("A tier is the quality floor a session runs at. A tier's definition is not a Behavior");
    expect(tool.description).toContain(
      "A knowledge entry starts unapproved: it reaches your parent task and the tasks under it right away, and every other task only after a human approves it.",
    );
    expect(tool.description).not.toMatch(/subtree|tree|sibling|cousin/);
    // 英語ルールの釘(ADR 0015 2026-08-21 追補)は、起草 verb が見える読み手で言う —— work の task には出ない(ADR 0438 決定1)
    expect(tool.description).toContain(BOARD_WRITE_LANGUAGE_RULE);
    // 見える読み手は床が通す review だけなので、「review だけ」の言い直しは無い(ADR 0438 決定1)
    expect(tool.description).toMatch(/^Turn your finding about an objected entry into memory/);
    expect(tool.description).not.toContain("Review only");
  } finally {
    await worker.close();
  }
});

it("propose_from_material は床が拒む読み手(work・Interview の受験者・memory_repair・meta-review)の tools/list に出ず、親を持つ review(RCA)には出る(#2201 / ADR 0438 決定1)", async () => {
  t = await bootTidepool({ workspace: charts });
  const at = t.clock.now();
  const work = registerTask(t.db, { type: "work", title: "w", purpose: "p", completion_criteria: "c", workspace: "charts" }, at, ...HUMAN_WEBUI);
  const root = pickupTask(
    t.db,
    registerTask(t.db, { type: "interview", title: "i", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }] }, at, ...HUMAN_WEBUI),
    "suzumedai",
    at,
    { assignee: "suzumedai" },
  )!;
  completeAudit(t.db, poseProbe(t.db, root, { title: "probe", probe: "p", completion_criteria: "c", rubric: "r" }, "suzumedai", at, "worker", POSED_HEAD), { verdict: "accepted", findings: "ok" }, "fugu", at, "worker");
  const [examinee] = listExaminees(t.db, root.id);
  const repair = registerTask(t.db, { type: "memory_repair", title: "repair", purpose: "p", completion_criteria: "c", parent_id: work.id }, at, ...HUMAN_WEBUI);
  const metaReview = registerTask(t.db, { type: "review", title: "m", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const rca = auditorRcaOn(t.db, work, at);
  const sees = async (taskId: string) => {
    const client = await mcpClient(t.mcpBaseUrl, taskId);
    try {
      return (await client.listTools()).tools.some((tool) => tool.name === "propose_from_material");
    } finally {
      await client.close();
    }
  };

  for (const reader of [work, examinee!, repair, metaReview]) expect(await sees(reader.id), reader.title).toBe(false);
  expect(await sees(rca.id)).toBe(true);
});

it("propose_from_material の拒否は tool error として返る(何を断るかは domain 層 —— tests/propose-from-material.test.ts が言う)", async () => {
  t = await bootTidepool();
  const work = await registerWork(t, "objected", "charts");
  // 起草 verb を持つ読み手(親を持つ review)が材料に無い id を渡す —— 床の拒否の読み手は verb を持たない(ADR 0438 決定1)
  const rca = auditorRcaOn(t.db, work, t.clock.now());
  await runNow(t, rca.id);
  await t.clock.advance(HOUR); // picked up into the slot

  expect(await propose(t, rca.id, { material_id: 999_999 })).toMatchObject({ isError: true, content: [{ text: expect.any(String) }] });
});

it("auditor RCA では author = RCA task の agent 名(auditorName の盤面)になり、settings の HTTP 一覧と管理MCP 一覧が同じ行を author の活動と cause つきで返す", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient, auditorName: "shako", workspace: charts });
  const [{ entry, kids }]: any[] = await objectedTasks(attributionClient, [{ title: "delegated", cause: "task_ambiguity", registrant: "tako" }]);
  const auditor = kids.find((x: any) => x.title === "rca (auditor): delegated");
  await runNow(t, auditor.id);

  const result = await propose(t, auditor.id, { material_id: entry.id });

  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  const { memory_entry_id } = body(result);
  const listed = await memoryEntries(t);
  expect(listed).toEqual([expect.objectContaining({ id: memory_entry_id, author: { activity: "rca", name: "shako" }, cause: "task_ambiguity" })]);

  const client = await managementMcpClient(t.baseUrl);
  try {
    expect(body(await client.callTool({ name: "list_memory_entries", arguments: {} }))).toEqual({ entries: listed });
  } finally {
    await client.close();
  }
});
