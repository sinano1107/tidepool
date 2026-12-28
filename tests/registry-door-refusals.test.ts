import { afterEach, expect, it } from "vitest";
import { AgentConfirmationRequiredError, BuiltInAgentNotEditableError, InvalidAgentIconError, UnknownAgentAuthorityError } from "../src/agent-create.js";
import { BelongingMarkMismatchError } from "../src/belonging-mark.js";
import { GitDirNotADirectoryError, NoOwnGitDirError, ShallowRepositoryError } from "../src/pickup-predicates.js";
import { ProfileConfirmationRequiredError } from "../src/profile-create.js";
import {
  InvalidAgentDefinitionError,
  InvalidAgentNameError,
  InvalidAuthorityProfileNameError,
  InvalidReviewAllowedCommandError,
  InvalidSkillAllowlistError,
  UnknownAgentError,
  UnknownAuthorityProfileError,
} from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable.js";
import { DeletionBlockedError, DeletionConfirmationRequiredError } from "../src/registry-write.js";
import { UnknownWorkspaceError, WorkspaceRepoMismatchError } from "../src/workspace.js";
import {
  BoardNamedProtectedBranchError,
  CheckoutHasOriginError,
  HeadRepoRejectedError,
  HeadRepoSendUnconfirmedError,
  HeadRepoTaskBranchesNotSentError,
  LiveCheckoutSignalsError,
  NotAGitRepositoryError,
  ProtectedBranchMissingError,
  RelativeClonePathError,
  WorkspaceMergePathsChangedError,
} from "../src/workspace-create.js";
import { api, bootTidepool, managementMcpClient, type Tidepool } from "./harness.js";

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

const register = { mode: "register", name: "reef", path: "/srv/reef" };
const clone = { mode: "clone", name: "reef", repo: "../reef" };
const publish = { repo: "octo/reef" };
const otherHome = new BelongingMarkMismatchError("/srv/reef", "home-b", "home-a");
const notAGitRepository = new NotAGitRepositoryError("/srv/reef");
const linkedWorktree = new GitDirNotADirectoryError("/srv/reef");
const subdirectory = new NoOwnGitDirError("/srv/reef", "/srv");
const shallow = new ShallowRepositoryError("/srv/reef");
const relativeClone = new RelativeClonePathError("../reef");
const boardBranch = new BoardNamedProtectedBranchError("reef", "board/main");
const pathsChanged = new WorkspaceMergePathsChangedError("reef", "instruction paths");
const rememberedRepo = new WorkspaceRepoMismatchError("workspace reef remembers another repo.");
const notSent = new HeadRepoTaskBranchesNotSentError("reef", "acme/fork", "no task branch was sent to it: a broken ref.");
const sendUnconfirmed = new HeadRepoSendUnconfirmedError("reef", "acme/fork", "a broken ref");
const SETTINGS_WARNING = "The protected branch has .claude as a symlink.";
const checkoutInUse = new LiveCheckoutSignalsError("/srv/reef", ["claude_settings_unhideable"], null, SETTINGS_WARNING);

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
  ["POST", "/api/workspaces", register, notAGitRepository, 400, { error: notAGitRepository.message }],
  ["POST", "/api/workspaces", register, linkedWorktree, 400, { error: linkedWorktree.message }],
  ["POST", "/api/workspaces", register, subdirectory, 400, { error: subdirectory.message }],
  ["POST", "/api/workspaces", register, shallow, 400, { error: shallow.message }],
  ["POST", "/api/workspaces", clone, relativeClone, 400, { error: relativeClone.message }],
  ["POST", "/api/workspaces", clone, boardBranch, 400, { error: boardBranch.message }],
  [
    "POST", "/api/workspaces", register, checkoutInUse,
    409, {
      error: checkoutInUse.message,
      confirm_required: true,
      live_checkout_signals: ["claude_settings_unhideable"],
      clone_landing: null,
      claude_settings_unhideable_warning: SETTINGS_WARNING,
    },
  ],
  ["PATCH", "/api/workspaces/reef", { head_repo: "" }, otherHome, 400, { error: otherHome.message }],
  ["PATCH", "/api/workspaces/reef", { instruction_paths: [] }, pathsChanged, 409, { error: pathsChanged.message }],
  ["PATCH", "/api/workspaces/reef", { head_repo: "acme/fork", confirm: true }, sendUnconfirmed, 502, { error: sendUnconfirmed.message, saved: true }],
  ["POST", "/api/workspaces/reef/publish", publish, otherHome, 400, { error: otherHome.message }],
  ["POST", "/api/workspaces/reef/publish", publish, rememberedRepo, 400, { error: rememberedRepo.message }],
] as const)("HTTP: %s %s の拒否 %#", async (method, path, body, err, status, json) => {
  t = await bootRefusing(err);

  const res = await api(t.baseUrl, method, path, body);

  expect(res.status).toBe(status);
  expect(res.json).toEqual(json);
});

const agentArgs = { name: "tako", authority: "standard", provider: "anthropic", description: "d", skills: ["*"], system_prompt: "p" };
const profileArgs = { name: "risky", guidance: "g", assignable_to: [], merge: "escalate", outward_ceiling: "read" };
const AGENT_NEEDS_WEBUI = "dangerous values (instruction_maintainer_set) require human confirmation; confirm and save this in the WebUI's settings screen.";
const badCommand = new InvalidReviewAllowedCommandError("a,b", "a comma would inject");
const badHeadRepo = new HeadRepoRejectedError("head repo nope must be a GitHub repository written as owner/name.");
const hasOrigin = new CheckoutHasOriginError("reef", "https://example.com/reef.git", "/srv/reef");
const noProtectedBranch = new ProtectedBranchMissingError("reef", "trunk", "/srv/reef");

// 組み込み agent の編集、profile の作成の確認、workspace の扉のほかの型は tests/management-mcp.test.ts が言う
it.each([
  ["create_agent", agentArgs, new InvalidAgentNameError("tako", "taken"), 'invalid agent name "tako": taken'],
  ...(["create_agent", "update_agent"] as const).flatMap((tool) => [
    [tool, agentArgs, new InvalidAgentIconError("ab"), 'invalid agent icon "ab": must be a single Twemoji-covered emoji grapheme'] as const,
    [tool, agentArgs, new InvalidSkillAllowlistError("a*b", "bad glob"), 'invalid skill allowlist entry "a*b": bad glob'] as const,
    [tool, agentArgs, new InvalidAgentDefinitionError("tako", "unknown provider"), "agent tako: unknown provider"] as const,
    [tool, agentArgs, new AgentConfirmationRequiredError("tako", ["instruction_maintainer_set"]), AGENT_NEEDS_WEBUI] as const,
    [tool, agentArgs, new UnknownAgentAuthorityError("ghost"), "unknown authority profile: ghost"] as const,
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
  ["create_workspace", register, otherHome, otherHome.message],
  ["create_workspace", register, notAGitRepository, notAGitRepository.message],
  ["create_workspace", register, linkedWorktree, linkedWorktree.message],
  ["create_workspace", register, subdirectory, subdirectory.message],
  ["create_workspace", clone, relativeClone, relativeClone.message],
  ["create_workspace", clone, boardBranch, boardBranch.message],
  ["update_workspace", { name: "reef", review_allowed_commands: ["a,b"] }, badCommand, badCommand.message],
  ["update_workspace", { name: "reef", head_repo: "nope" }, badHeadRepo, badHeadRepo.message],
  ["update_workspace", { name: "reef", instruction_paths: [] }, pathsChanged, pathsChanged.message],
  ["publish_workspace", { name: "reef", ...publish }, hasOrigin, hasOrigin.message],
  ["publish_workspace", { name: "reef", ...publish }, noProtectedBranch, noProtectedBranch.message],
  ["publish_workspace", { name: "reef", ...publish }, rememberedRepo, rememberedRepo.message],
] as const)("管理MCP: %s の拒否 %#", async (tool, args, err, text) => {
  t = await bootRefusing(err);

  expect(await toolRefusal(tool, args)).toBe(text);
});

// 管理MCP からは届かない: 削除の扉は無く、出元 repo の設定は確認が要り(ADR 0088)、使用中の checkout の確認は register が受け取る。
// 種類が届いたときの返し方だけを言う
it.each([
  ["塞がっている削除", new DeletionBlockedError("agent", "tako", [{ code: "board_default" }]), 'agent "tako" cannot be deleted: it is the board\'s default'],
  ["削除の確認", new DeletionConfirmationRequiredError("agent", "tako"), 'registry upstream error: deleting agent "tako" requires human confirmation'],
  ["保存の後に送れなかったタスクブランチ", notSent, `registry upstream error: ${notSent.message}`],
  ["保存と送りの後に確認できなかった ref", sendUnconfirmed, `registry upstream error: ${sendUnconfirmed.message}`],
  ["register の外の使用中の checkout の確認", checkoutInUse, `registry upstream error: ${checkoutInUse.message}`],
])("管理MCP: %s の返し方", async (_kind, err, text) => {
  t = await bootRefusing(err);

  expect(await toolRefusal("create_agent", agentArgs)).toBe(text);
});

// 着地先を提案できるときの文は tests/management-mcp.test.ts が言う
it("管理MCP: register は使用中の checkout の確認を立てて登録し、設定の警告を結果に載せる", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async (input) => {
        if (input.mode === "register" && input.confirm) return "/srv/reef";
        throw checkoutInUse;
      },
    },
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({ name: "create_workspace", arguments: register });
    expect(JSON.parse(result.content[0].text)).toEqual({
      path: "/srv/reef",
      notice: `Registered as asked. Registration warnings (claude_settings_unhideable). Tell the human what was observed.\n${SETTINGS_WARNING}`,
    });
  } finally {
    await client.close();
  }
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
