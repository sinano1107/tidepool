import { afterEach, expect, it } from "vitest";
import { AgentConfirmationRequiredError, BuiltInAgentNotEditableError, createAgent, InvalidAgentIconError, updateAgent } from "../src/agent-create.js";
import { ProfileConfirmationRequiredError } from "../src/profile-create.js";
import {
  InvalidAgentDefinitionError,
  InvalidAgentNameError,
  InvalidAuthorityProfileNameError,
  InvalidSkillAllowlistError,
  UnknownAgentError,
  UnknownAuthorityProfileError,
} from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable.js";
import { DeletionBlockedError, DeletionConfirmationRequiredError } from "../src/registry-write.js";
import { UnknownWorkspaceError } from "../src/workspace.js";
import { api, bootTidepool, managementMcpClient, type Tidepool } from "./harness.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

let t: Tidepool;
afterEach(() => t?.stop());

/** 書き込みの扉がどれも `err` で断る盤面。 */
const bootRefusing = (err: Error) => {
  const refuse = async (): Promise<never> => {
    throw err;
  };
  return bootTidepool({
    workspaceAdmin: { create: refuse, update: refuse, publish: refuse, delete: refuse },
    agentAdmin: { create: refuse, update: refuse, delete: refuse },
    profileAdmin: { create: refuse, update: refuse, delete: refuse },
  });
};

const unreadable = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "workspaces.yaml does not parse" });
const UNREADABLE_TEXT = "workspaces.yaml does not parse; pickup and landing are stopped until the registry question is answered";

const agent = { authority: "standard", provider: "anthropic", description: "d", skills: ["*"], systemPrompt: "p" };

// ほかの型は、扉ごとの endpoint のテストが status と本文を言っている
it.each([
  ["POST", "/api/agents", { ...agent, name: "tako" }, new InvalidSkillAllowlistError("a*b", "bad glob"), 400, { error: 'invalid skill allowlist entry "a*b": bad glob' }],
  ["PATCH", "/api/agents/tako", agent, new InvalidSkillAllowlistError("a*b", "bad glob"), 400, { error: 'invalid skill allowlist entry "a*b": bad glob' }],
  [
    "PATCH", "/api/agents/fugu", agent, new BuiltInAgentNotEditableError("fugu"),
    409, { error: 'agent "fugu" is built-in and cannot be edited — create a same-named registry entry to shadow it', blocked: true },
  ],
  ["DELETE", "/api/profiles/ghost", {}, new UnknownAuthorityProfileError("ghost"), 404, { error: "unknown authority profile: ghost" }],
  [
    "DELETE", "/api/profiles/standard", {}, new DeletionConfirmationRequiredError("profile", "standard"),
    409, { error: 'deleting profile "standard" requires human confirmation', confirm_required: true },
  ],
  [
    "DELETE", "/api/profiles/standard", {}, new DeletionBlockedError("profile", "standard", [{ code: "referenced_by_agents", agents: ["tako"] }]),
    409, { error: 'profile "standard" cannot be deleted: authority of agent(s): tako', blocked: true, reasons: [{ code: "referenced_by_agents", agents: ["tako"] }] },
  ],
  ["DELETE", "/api/workspaces/ghost", {}, new UnknownWorkspaceError("ghost"), 404, { error: "unknown workspace: ghost" }],
  ["POST", "/api/agents", { ...agent, name: "tako" }, unreadable, 503, { error: UNREADABLE_TEXT }],
] as const)("HTTP: %s %s の拒否 %#", async (method, path, body, err, status, json) => {
  t = await bootRefusing(err);

  const res = await api(t.baseUrl, method, path, body);

  expect(res.status).toBe(status);
  expect(res.json).toEqual(json);
});

const agentArgs = { name: "tako", authority: "standard", provider: "anthropic", description: "d", skills: ["*"], system_prompt: "p" };
const profileArgs = { name: "risky", guidance: "g", assignable_to: [], merge: "escalate", outward_ceiling: "read" };
const AGENT_NEEDS_WEBUI = "dangerous values (instruction_maintainer_set) require human confirmation; confirm and save this in the WebUI's settings screen.";

// 組み込み agent の編集と profile の作成の確認は tests/management-mcp.test.ts が言う
it.each([
  ["create_agent", agentArgs, new InvalidAgentNameError("tako", "taken"), 'invalid agent name "tako": taken'],
  ...(["create_agent", "update_agent"] as const).flatMap((tool) => [
    [tool, agentArgs, new InvalidAgentIconError("ab"), 'invalid agent icon "ab": must be a single Twemoji-covered emoji grapheme'] as const,
    [tool, agentArgs, new InvalidSkillAllowlistError("a*b", "bad glob"), 'invalid skill allowlist entry "a*b": bad glob'] as const,
    [tool, agentArgs, new InvalidAgentDefinitionError("tako", "unknown provider"), "agent tako: unknown provider"] as const,
    [tool, agentArgs, new AgentConfirmationRequiredError("tako", ["instruction_maintainer_set"]), AGENT_NEEDS_WEBUI] as const,
  ]),
  ["update_agent", agentArgs, new UnknownAgentError("tako"), "unknown agent: tako"],
  ["create_profile", profileArgs, new InvalidAuthorityProfileNameError("risky", "taken"), 'invalid authority profile name "risky": taken'],
  ["update_profile", profileArgs, new UnknownAuthorityProfileError("risky"), "unknown authority profile: risky"],
  [
    "update_profile", profileArgs, new ProfileConfirmationRequiredError("risky", ["merge_auto_if_ci_green", "assignable_to_wildcard"]),
    "dangerous values (merge_auto_if_ci_green, assignable_to_wildcard) require human confirmation; confirm and save this in the WebUI's settings screen.",
  ],
  ["update_workspace", { name: "ghost" }, new UnknownWorkspaceError("ghost"), "unknown workspace: ghost"],
  ["publish_workspace", { name: "ghost", repo: "octo/ghost" }, new UnknownWorkspaceError("ghost"), "unknown workspace: ghost"],
  ["create_agent", agentArgs, unreadable, UNREADABLE_TEXT],
] as const)("管理MCP: %s の拒否 %#", async (tool, args, err, text) => {
  t = await bootRefusing(err);

  expect(await toolRefusal(tool, args)).toBe(text);
});

// 削除の扉は管理MCP に無い(ADR 0088)。種類が届いたときの返し方だけを言う
it.each([
  ["塞がっている削除", new DeletionBlockedError("agent", "tako", [{ code: "board_default" }]), 'agent "tako" cannot be deleted: it is the board\'s default'],
  ["削除の確認", new DeletionConfirmationRequiredError("agent", "tako"), 'registry upstream error: deleting agent "tako" requires human confirmation'],
])("管理MCP: %s の返し方", async (_kind, err, text) => {
  t = await bootRefusing(err);

  expect(await toolRefusal("create_agent", agentArgs)).toBe(text);
});

// 本物の扉が投げる型で確かめる
it.each(["create_agent", "update_agent"])("管理MCP: %s は知らない authority profile の拒否を文のまま返す", async (tool) => {
  const registry = { dir: await makeRegistry(), mode: "purely-local" as const, homeId: TEST_BOARD_HOME };
  t = await bootTidepool({
    agentAdmin: {
      create: (input) => createAgent(input, { registry, db: t.db, clock: t.clock }),
      update: (input) => updateAgent(input, { registry, db: t.db, clock: t.clock }),
    },
  });

  expect(await toolRefusal(tool, { ...agentArgs, name: tool === "create_agent" ? "tako" : "deckhand", authority: "ghost" })).toBe("unknown authority profile: ghost");
});

async function toolRefusal(name: string, args: Record<string, unknown>): Promise<string> {
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    return result.content[0].text;
  } finally {
    await client.close();
  }
}
