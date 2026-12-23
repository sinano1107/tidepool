import { afterEach, expect, it } from "vitest";
import { createAgent, deleteAgent, listAgentViews, updateAgent } from "../src/agent-create.js";
import { loadRegistry, ownEntry, type RegistrySource } from "../src/registry.js";
import { api, bootTidepool, type Tidepool } from "./harness.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

let t: Tidepool;
afterEach(() => t?.stop());

const MY_FUGU_MD = `---
version: "1"
authority: standard
description: My own auditor.
icon: "🦈"
provider: anthropic
skills:
  - "@workspace"
---
You are my fugu.
`;

/** 合成 root(server-options.ts の `agentAdmin` / `agentRegisteredChecker`)と
 *  同じ束ね方で、本物の registry clone に配線した盤面。組み込みの印も削除の門も
 *  registry の読み込みから出てくるので、stub の agentAdmin では観測できない。 */
async function bootWithRegistry(files: Record<string, string> = {}): Promise<Tidepool> {
  const dir = await makeRegistry(files);
  const registry: RegistrySource = { dir, mode: "purely-local", homeId: TEST_BOARD_HOME };
  const deps = { registry };
  const load = () => loadRegistry(dir, "purely-local");
  return bootTidepool({
    workerId: "deckhand",
    agentAdmin: {
      create: (input) => createAgent(input, { ...deps, db: t.db, clock: t.clock }),
      list: () => listAgentViews({ ...deps, db: t.db, clock: t.clock }),
      update: (input) => updateAgent(input, { ...deps, db: t.db, clock: t.clock }),
      delete: (input, refs) => deleteAgent(input, { ...deps, ...refs, db: t.db, clock: t.clock }),
      authorityProfiles: () => Object.keys(load().authority),
    },
    agentRegistered: (name) => ownEntry(load().agents, name) !== undefined,
    resolvesToBuiltIn: (name) => ownEntry(load().agents, name)?.builtin === true,
  });
}

function agentRow(json: any, name: string) {
  return json.agents.find((agent: { name: string }) => agent.name === name);
}

it("agent 一覧は組み込みの fugu を built-in として、同名の registry エントリを shadows built-in として映す(ADR 0117 決定2)", async () => {
  t = await bootWithRegistry();

  const builtIn = await api(t.baseUrl, "GET", "/api/agents");
  expect(agentRow(builtIn.json, "fugu")).toMatchObject({ builtin: true, skills: ["@workspace"] });
  expect(agentRow(builtIn.json, "fugu").shadowsBuiltIn).toBeUndefined();

  await t.stop();
  t = await bootWithRegistry({ "agents/fugu.md": MY_FUGU_MD });

  const shadowed = await api(t.baseUrl, "GET", "/api/agents");
  expect(agentRow(shadowed.json, "fugu")).toMatchObject({
    shadowsBuiltIn: true,
    description: "My own auditor.",
  });
  expect(agentRow(shadowed.json, "fugu").builtin).toBeUndefined();
  // 印は機械の解決を映すだけ —— 組み込みでない名前には付かない
  expect(agentRow(shadowed.json, "deckhand").shadowsBuiltIn).toBeUndefined();
});

it("agent 一覧は組み込みの Interviewer suzumedai も built-in として映す(ADR 0269 決定1)", async () => {
  t = await bootWithRegistry();

  const listed = await api(t.baseUrl, "GET", "/api/agents");

  expect(agentRow(listed.json, "suzumedai")).toMatchObject({ builtin: true, icon: "🐠", skills: ["@workspace"] });
});

it("Interviewer ポインタを替えると、Interview の root の空の assignee はその名前に解決される —— 本番の review は Auditor のまま(ADR 0269 決定2)", async () => {
  t = await bootTidepool({ auditorName: "fugu", interviewerName: "shako" });
  const review = { type: "review", purpose: "p", completion_criteria: "c" };
  const target = { provider: "anthropic", model: "claude-opus-4-6", effort: "high" };

  const root = await api(t.baseUrl, "POST", "/api/tasks", { type: "interview", title: "interview", hypothesis: "h", tier: "frontier", interview_targets: [target] });
  const plain = await api(t.baseUrl, "POST", "/api/tasks", { ...review, title: "review" });

  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.json.id}`)).json).toMatchObject({ assignee: "shako", raw_assignee: null });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${plain.json.id}`)).json).toMatchObject({ assignee: "fugu", raw_assignee: null });
});

it("fugu の作成は成功し、応答が組み込みを shadow することを告げる(ADR 0117 決定2: 静かな shadow は作らない)", async () => {
  t = await bootWithRegistry();

  const res = await api(t.baseUrl, "POST", "/api/agents", {
    name: "fugu",
    authority: "standard",
    provider: "anthropic",
    skills: ["@workspace"],
    description: "My own auditor.",
    systemPrompt: "You are my fugu.",
  });

  expect(res.status).toBe(201);
  expect(res.json).toEqual({ shadows_built_in: true });
  const listed = await api(t.baseUrl, "GET", "/api/agents");
  expect(agentRow(listed.json, "fugu")).toMatchObject({ shadowsBuiltIn: true });
});

it("shadow している fugu は、Auditor ポインタが指していても review が参照していても削除でき、一覧は built-in に戻る(ADR 0087 決定3 の唯一の例外 / ADR 0228 決定3)", async () => {
  t = await bootWithRegistry({ "agents/fugu.md": MY_FUGU_MD });
  await api(t.baseUrl, "POST", "/api/tasks", {
    type: "work",
    title: "reviewed by fugu",
    purpose: "p",
    completion_criteria: "c",
    review_by: ["fugu"],
  });

  const res = await api(t.baseUrl, "DELETE", "/api/agents/fugu", { confirm: true });

  expect(res.status).toBe(200);
  const listed = await api(t.baseUrl, "GET", "/api/agents");
  expect(agentRow(listed.json, "fugu")).toMatchObject({ builtin: true });
});

it("registry ファイルの無い fugu の削除は「組み込みは消せない」で拒まれる —— not found ではない(ADR 0117 決定2)", async () => {
  t = await bootWithRegistry();

  const res = await api(t.baseUrl, "DELETE", "/api/agents/fugu", { confirm: true });

  expect(res.status).toBe(409);
  expect(res.json.blocked).toBe(true);
  expect(res.json.reasons).toEqual([{ code: "built_in" }]);
  expect(res.json.error).toContain("built-in");
});

it("組み込みの fugu への更新は拒まれる —— 編集の扉が静かに shadow のファイルを書くことはない(ADR 0117 決定2)", async () => {
  t = await bootWithRegistry();

  const res = await api(t.baseUrl, "PATCH", "/api/agents/fugu", {
    authority: "standard",
    provider: "anthropic",
    skills: ["*"],
    description: "hijacked",
    systemPrompt: "",
  });

  expect(res.status).toBe(409);
  expect(res.json.error).toContain("built-in");
  const listed = await api(t.baseUrl, "GET", "/api/agents");
  expect(agentRow(listed.json, "fugu")).toMatchObject({ builtin: true, skills: ["@workspace"] });
});

it("review_by の fugu は組み込み・shadow のどちらの状態でも登録の門を通る(ADR 0117 決定2: 名前はどこでも1つの識別子)", async () => {
  const body = {
    type: "work",
    title: "reviewed by fugu",
    purpose: "p",
    completion_criteria: "c",
    review_by: ["fugu"],
  };
  t = await bootWithRegistry();

  expect((await api(t.baseUrl, "POST", "/api/tasks", body)).status).toBe(201);

  await t.stop();
  t = await bootWithRegistry({ "agents/fugu.md": MY_FUGU_MD });

  expect((await api(t.baseUrl, "POST", "/api/tasks", body)).status).toBe(201);
});

// shadow している間に通ることはドメイン層(tests/human-verbs.test.ts)が持つ。ここは拒否の写像だけ(ADR 0107 決定3)
it("組み込みに解決される assignee の work の登録は 400 に写る(ADR 0228 決定1)", async () => {
  t = await bootWithRegistry();

  const refused = await api(t.baseUrl, "POST", "/api/tasks", {
    type: "work",
    title: "work for fugu",
    purpose: "p",
    completion_criteria: "c",
    assignee: "fugu",
  });
  expect(refused.status).toBe(400);
  expect(refused.json.error).toBe("agent fugu is the built-in agent, which runs only reviews, Interviews, memory repairs and routing repairs");
});
