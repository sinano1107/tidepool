import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createAgent, listAgentViews, updateAgent } from "../src/agent-create.js";
import { loadRegistry, ownEntry, type RegistrySource } from "../src/registry.js";
import { updateWorkspace } from "../src/workspace-create.js";
import { api, bootTidepool, managementMcpClient, type Tidepool } from "./harness.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

let t: Tidepool;
afterEach(() => t?.stop());

/** 合成 root と同じ束ね方で、本物の registry clone に配線した盤面(agent と workspace の扉)。 */
async function bootWithRegistry() {
  const dir = await makeRegistry();
  const registry: RegistrySource = { dir, mode: "purely-local", homeId: TEST_BOARD_HOME };
  t = await bootTidepool({
    agentAdmin: {
      create: (input) => createAgent(input, { registry, db: t.db, clock: t.clock }),
      list: () => listAgentViews({ registry, db: t.db, clock: t.clock }),
      update: (input) => updateAgent(input, { registry, db: t.db, clock: t.clock }),
      authorityProfiles: () => Object.keys(loadRegistry(dir, "purely-local").authority),
    },
    workspaceAdmin: { update: (input) => updateWorkspace(input, { db: t.db, clock: t.clock, registry, workspacesBaseDir: t.dir }) },
  });
  return dir;
}

const agent = { authority: "standard", description: "Keeps the instructions.", provider: "anthropic", skills: ["@workspace"], systemPrompt: "You keep the instructions." };

it("saves and clears skill injection and unlock through the WebUI without dangerous-value confirmation, and checks the management MCP declaration", async () => {
  const dir = await bootWithRegistry();
  const name = "kelp";
  const created = await api(t.baseUrl, "POST", "/api/agents", { name, ...agent, skills: ["@host"], injectSkills: ["harbor-guide"], unlockSkills: ["tide-chart"] });
  expect(created.status).toBe(201);
  expect(loadRegistry(dir, "purely-local").agents[name]).toMatchObject({ injectSkills: ["harbor-guide"], unlockSkills: ["tide-chart"] });
  // the edit form resubmits what the list returns, so a column missing there would be cleared by the next save
  expect((await api(t.baseUrl, "GET", "/api/agents")).json.agents.find((listed: { name: string }) => listed.name === name)).toMatchObject({ unlockSkills: ["tide-chart"] });

  const client = await managementMcpClient(t.baseUrl);
  try {
    const result = await client.callTool({
      name: "update_agent",
      arguments: { name, authority: "standard", description: "d", provider: "anthropic", skills: [], system_prompt: "p", inject_skills: ["harbor-guide"] },
    });
    expect(result.isError).toBe(true);
    const unlocked = await client.callTool({
      name: "update_agent",
      arguments: { name, authority: "standard", description: "d", provider: "anthropic", skills: ["@host"], system_prompt: "p", unlock_skills: ["reef-map"] },
    });
    expect(unlocked.isError).toBeFalsy();
    expect(loadRegistry(dir, "purely-local").agents[name]?.unlockSkills).toEqual(["reef-map"]);
  } finally {
    await client.close();
  }
  expect((await api(t.baseUrl, "PATCH", "/api/agents/kelp", { ...agent, injectSkills: [], unlockSkills: [] })).status).toBe(200);
  expect(loadRegistry(dir, "purely-local").agents[name]?.injectSkills).toBeUndefined();
  expect(loadRegistry(dir, "purely-local").agents[name]?.unlockSkills).toBeUndefined();
});

it("指示の保守役の宣言を立てるのは危険な値の門を通り、立った宣言は registry と一覧に載り、立ったままの編集と下ろすのは門を通らない(ADR 0448 決定3)", async () => {
  const dir = await bootWithRegistry();
  const maintainer = () => ownEntry(loadRegistry(dir, "purely-local").agents, "kelp")?.instructionMaintainer;

  const unconfirmed = await api(t.baseUrl, "POST", "/api/agents", { name: "kelp", ...agent, instructionMaintainer: true });
  expect(unconfirmed.status).toBe(409);
  expect(unconfirmed.json).toMatchObject({ confirm_required: true, dangerous_values: ["instruction_maintainer_set"] });
  expect(ownEntry(loadRegistry(dir, "purely-local").agents, "kelp")).toBeUndefined();

  const confirmed = await api(t.baseUrl, "POST", "/api/agents", { name: "kelp", ...agent, instructionMaintainer: true, confirmDangerous: true });
  expect(confirmed.status).toBe(201);
  expect(readFileSync(join(dir, "agents/kelp.md"), "utf8")).toContain("instruction_maintainer: true");
  expect(maintainer()).toBe(true);
  expect((await api(t.baseUrl, "GET", "/api/agents")).json.agents.find((a: { name: string }) => a.name === "kelp")).toMatchObject({ instructionMaintainer: true });

  // 編集フォームは定義を丸ごと出し直す —— 立ったままの再送は立てる値ではない
  expect((await api(t.baseUrl, "PATCH", "/api/agents/kelp", { ...agent, description: "Still keeps them.", instructionMaintainer: true })).status).toBe(200);
  expect((await api(t.baseUrl, "PATCH", "/api/agents/kelp", agent)).status).toBe(200);
  expect(maintainer()).toBeUndefined();
  const again = await api(t.baseUrl, "PATCH", "/api/agents/kelp", { ...agent, instructionMaintainer: true });
  expect(again.status).toBe(409);
  expect(again.json).toMatchObject({ confirm_required: true, dangerous_values: ["instruction_maintainer_set"] });

  const client = await managementMcpClient(t.baseUrl);
  try {
    const viaMcp: any = await client.callTool({ name: "update_agent", arguments: { name: "kelp", authority: "standard", description: "d", provider: "anthropic", skills: ["@workspace"], system_prompt: "s", instruction_maintainer: true } });
    expect(viaMcp.isError).toBe(true);
    expect(viaMcp.content[0].text).toBe("dangerous values (instruction_maintainer_set) require human confirmation; confirm and save this in the WebUI's settings screen.");
  } finally {
    await client.close();
  }
  expect(maintainer()).toBeUndefined();
});

it("workspace の instruction_paths は足すのは門を通らず、外すのは危険な値の門を通る —— WebUI と管理 MCP の同じ扉で(ADR 0448 決定2)", async () => {
  const dir = await bootWithRegistry();
  const declared = () => loadRegistry(dir, "purely-local").workspaces.tidepool?.instruction_paths;

  expect((await api(t.baseUrl, "PATCH", "/api/workspaces/tidepool", { instruction_paths: ["CODING_STANDARDS.md", "docs/agents/**"] })).status).toBe(200);
  expect(declared()).toEqual(["CODING_STANDARDS.md", "docs/agents/**"]);

  const removed = await api(t.baseUrl, "PATCH", "/api/workspaces/tidepool", { instruction_paths: ["docs/agents/**"] });
  expect(removed.status).toBe(409);
  expect(removed.json).toMatchObject({ confirm_required: true, dangerous_values: ["instruction_paths_removed"] });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const viaMcp: any = await client.callTool({ name: "update_workspace", arguments: { name: "tidepool", instruction_paths: [] } });
    expect(viaMcp.isError).toBe(true);
    expect(viaMcp.content[0].text).toContain("instruction_paths_removed");
  } finally {
    await client.close();
  }
  expect(declared()).toEqual(["CODING_STANDARDS.md", "docs/agents/**"]);

  expect((await api(t.baseUrl, "PATCH", "/api/workspaces/tidepool", { instruction_paths: [], confirm: true })).status).toBe(200);
  expect(declared()).toBeUndefined();
});

it("確認つきで instruction_paths を外す編集は、確認の後に足された path を外さない —— 編集が基にした宣言と食い違えば拒む(ADR 0448 決定2)", async () => {
  const dir = await bootWithRegistry();
  const declared = () => loadRegistry(dir, "purely-local").workspaces.tidepool?.instruction_paths;
  await api(t.baseUrl, "PATCH", "/api/workspaces/tidepool", { instruction_paths: ["docs/agents/**"] });
  const remove = { instruction_paths: [], expected_instruction_paths: ["docs/agents/**"], confirm: true };
  await api(t.baseUrl, "PATCH", "/api/workspaces/tidepool", { instruction_paths: ["docs/agents/**", "CODING_STANDARDS.md"] });

  const stale = await api(t.baseUrl, "PATCH", "/api/workspaces/tidepool", remove);

  expect(stale.status).toBe(409);
  expect(stale.json.error).toBe('workspace "tidepool" instruction paths changed. Reload Settings and review your edit.');
  expect(declared()).toEqual(["docs/agents/**", "CODING_STANDARDS.md"]);
  const client = await managementMcpClient(t.baseUrl);
  try {
    const viaMcp: any = await client.callTool({ name: "update_workspace", arguments: { name: "tidepool", instruction_paths: ["docs/agents/**", "CODING_STANDARDS.md", "x.md"], expected_instruction_paths: ["docs/agents/**"] } });
    expect(viaMcp.content[0].text).toBe('workspace "tidepool" instruction paths changed. Reload Settings and review your edit.');
  } finally {
    await client.close();
  }
  expect((await api(t.baseUrl, "PATCH", "/api/workspaces/tidepool", { ...remove, expected_instruction_paths: ["docs/agents/**", "CODING_STANDARDS.md"] })).status).toBe(200);
  expect(declared()).toBeUndefined();
});
