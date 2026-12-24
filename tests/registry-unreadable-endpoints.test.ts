import { afterEach, expect, it } from "vitest";
import { createAgent, listAgentViews } from "../src/agent-create.js";
import { createProfile, listProfileViews } from "../src/profile-create.js";
import { RegistryUnreadableError } from "../src/registry-unreadable.js";
import { createWorkspace, listWorkspaceViews } from "../src/workspace-create.js";
import { api, bootTidepool, type Tidepool } from "./harness.js";
import { breakRegistry, makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

let t: Tidepool;
afterEach(() => t?.stop());

const agent = { authority: "standard", provider: "anthropic", description: "General work", skills: [], systemPrompt: "" };
const profile = { guidance: "", assignable_to: [], merge: "external", outward_ceiling: "read" };

// ADR 0403 決定5: 読めない registry に当たった人間の要求は、外部の一手の失敗(502)ではなく止まりの理由(503)を返す
it.each([
  ["POST", "/api/workspaces", { mode: "create", name: "lagoon" }],
  ["PATCH", "/api/workspaces/lagoon", {}],
  ["POST", "/api/workspaces/lagoon/publish", { repo: "octo/lagoon" }],
  ["DELETE", "/api/workspaces/lagoon", {}],
  ["POST", "/api/agents", { ...agent, name: "tako" }],
  ["PATCH", "/api/agents/tako", agent],
  ["DELETE", "/api/agents/tako", {}],
  ["POST", "/api/profiles", { ...profile, name: "risky" }],
  ["PATCH", "/api/profiles/risky", {}],
  ["DELETE", "/api/profiles/risky", {}],
] as const)("registry が読めないと、%s %s は 503 を返す", async (method, path, body) => {
  const unreadable = async (): Promise<never> => {
    throw new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "workspaces.yaml does not parse" });
  };
  t = await bootTidepool({
    workspaceAdmin: { create: unreadable, update: unreadable, publish: unreadable, delete: unreadable },
    agentAdmin: { create: unreadable, update: unreadable, delete: unreadable },
    profileAdmin: { create: unreadable, update: unreadable, delete: unreadable },
  });

  expect((await api(t.baseUrl, method, path, body)).status).toBe(503);
});

// registry のファイルに既にある不正な名前は、要求の名前の誤り(400)ではない
it.each([
  ["workspace", { "workspaces.yaml": "Bad Name:\n  path: /nonexistent/bad\n" }, "/api/workspaces", { mode: "create", name: "lagoon" }],
  ["agent", { "agents/Bad Name.md": "---\ndescription: d\nversion: \"1\"\nauthority: standard\nprovider: anthropic\nskills: []\n---\nYou are bad.\n" }, "/api/agents", { ...agent, name: "tako" }],
  ["authority profile", { "authority/Bad Name.yaml": "guidance: g\nassignable_to: []\nmerge: external\noutward_ceiling: read\n" }, "/api/profiles", { ...profile, name: "risky" }],
] as const)("registry に不正な %s の名前があると、作成の要求は 503 を返す", async (_kind, files, path, body) => {
  const registry = { dir: await makeRegistry(files), mode: "purely-local" as const, homeId: TEST_BOARD_HOME };
  const workspacesBaseDir = await tempDir("tidepool-unreadable-");
  t = await bootTidepool({
    workspaceAdmin: { create: (input) => createWorkspace(input, { registry, workspacesBaseDir, db: t.db, clock: t.clock }) },
    agentAdmin: { create: (input) => createAgent(input, { registry, db: t.db, clock: t.clock }) },
    profileAdmin: { create: (input) => createProfile(input, { registry, db: t.db, clock: t.clock }) },
  });

  expect((await api(t.baseUrl, "POST", path, body)).status).toBe(503);
});

// 一覧の GET は catch を持たないので、読めない registry はそのまま 503 の handler に届く —— 本物の扉の読みで確かめる
it.each(["/api/agents", "/api/workspaces", "/api/profiles"])("registry が読めないと、GET %s は 503 を返す", async (path) => {
  const registryDir = await makeRegistry();
  breakRegistry(registryDir);
  const registry = { dir: registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME };
  const workspacesBaseDir = await tempDir("tidepool-unreadable-");
  t = await bootTidepool({
    workspaceAdmin: { list: () => listWorkspaceViews({ registry, workspacesBaseDir, db: t.db, clock: t.clock }, "configured") },
    agentAdmin: { list: () => listAgentViews({ registry, db: t.db, clock: t.clock }) },
    profileAdmin: { list: () => listProfileViews({ registry, db: t.db, clock: t.clock }) },
  });

  expect((await api(t.baseUrl, "GET", path)).status).toBe(503);
});
