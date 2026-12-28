import { afterEach, expect, it } from "vitest";
import { BuiltInAgentNotEditableError } from "../src/agent-create.js";
import { ProfileConfirmationRequiredError } from "../src/profile-create.js";
import { InvalidAgentNameError, InvalidAuthorityProfileNameError, UnknownAgentError, UnknownAuthorityProfileError } from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable.js";
import { DeletionBlockedError, type DeletionBlockedReason, DeletionConfirmationRequiredError, RegistryPushFailedError } from "../src/registry-write.js";
import {
  GitHubIdentityMissingError,
  HeadRepoTaskBranchesNotSentError,
  LiveCheckoutSignalsError,
  WorkspaceMergePathsChangedError,
  WorkspaceRegistryUnprotectError,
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

// どの型がどの種類かは tests/registry-door-refusal-kind.test.ts が言う。ここは種類ごとに1つの型を借りる
const SETTINGS_WARNING = "The protected branch has .claude as a symlink.";
const inUse = new LiveCheckoutSignalsError("/srv/reef", ["uncommitted_changes", "claude_subagents"], "/mnt/workspaces/reef");
const inUseWithWarning = new LiveCheckoutSignalsError("/srv/reef", ["claude_settings_unhideable"], null, SETTINGS_WARNING);
const dangerous = new ProfileConfirmationRequiredError("risky", ["merge_auto_if_ci_green", "assignable_to_wildcard"]);
const builtIn = new BuiltInAgentNotEditableError("fugu");
const pathsChanged = new WorkspaceMergePathsChangedError("reef", "instruction paths");
const unprotect = new WorkspaceRegistryUnprotectError("reef", { reason: "unreadable_registry_origin" });
const identityMissing = new GitHubIdentityMissingError();
const unreadable = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "workspaces.yaml does not parse" });
const notSent = new HeadRepoTaskBranchesNotSentError("reef", "acme/fork", "no task branch was sent to it: a broken ref.");
const pushFailed = new RegistryPushFailedError("non-fast-forward");
const landingEnds = [
  { id: "t1", title: "ship", pr_number: 1, pr_head_lacks_unpushed_content: true },
  { id: "t2", title: "repair", pr_number: null, pr_head_lacks_unpushed_content: false },
];
const blockedBy: DeletionBlockedReason[] = [
  { code: "unsettled_tasks", count: 3 },
  { code: "landing_in_progress", task_ids: ["t3"] },
];

const agent = { authority: "standard", provider: "anthropic", description: "d", skills: ["*"], systemPrompt: "p" };
const profile = { name: "risky", guidance: "g", assignable_to: [], merge: "escalate", outward_ceiling: "read" };
const register = { mode: "register", name: "reef", path: "/srv/reef" };

// 書き込みの扉はどれも、「registry が読めない」のほかの行に1度は出る: 写しを通し忘れた扉は 500 を返すが、読めない registry だけは扉の外の
// handler が同じ 503 を返す(ADR 0403 決定5)
it.each<[kind: string, method: string, path: string, body: object, err: Error, status: number, carried?: object]>([
  ["直せば通る", "POST", "/api/agents", { ...agent, name: "tako" }, new InvalidAgentNameError("tako", "taken"), 400],
  ["対象が無い", "DELETE", "/api/profiles/ghost", {}, new UnknownAuthorityProfileError("ghost"), 404],
  [
    "確認が要る(危険な値)", "PATCH", "/api/profiles/risky", {}, dangerous,
    409, { confirm_required: true, dangerous_values: ["merge_auto_if_ci_green", "assignable_to_wildcard"] },
  ],
  [
    "確認が要る(使用中の checkout)", "POST", "/api/workspaces", register, inUse,
    409, { confirm_required: true, live_checkout_signals: ["uncommitted_changes", "claude_subagents"], clone_landing: "/mnt/workspaces/reef" },
  ],
  [
    "確認が要る(使用中の checkout、着地先が無く設定の警告がある)", "POST", "/api/workspaces", register, inUseWithWarning,
    409, { confirm_required: true, live_checkout_signals: ["claude_settings_unhideable"], clone_landing: null, claude_settings_unhideable_warning: SETTINGS_WARNING },
  ],
  ["確認が要る(削除)", "DELETE", "/api/agents/tako", {}, new DeletionConfirmationRequiredError("agent", "tako"), 409, { confirm_required: true }],
  [
    "確認が要る(着地が終わる削除)", "DELETE", "/api/workspaces/reef", {}, new DeletionConfirmationRequiredError("workspace", "reef", landingEnds),
    409, { confirm_required: true, landing_ends: landingEnds },
  ],
  ["塞がっている(削除)", "DELETE", "/api/workspaces/reef", {}, new DeletionBlockedError("workspace", "reef", blockedBy), 409, { blocked: true, reasons: blockedBy }],
  ["塞がっている(組み込み agent の編集)", "PATCH", "/api/agents/fugu", agent, builtIn, 409, { blocked: true }],
  ["宣言が変わった", "PATCH", "/api/workspaces/reef", { instruction_paths: [] }, pathsChanged, 409],
  ["確認でも通らない", "PATCH", "/api/workspaces/reef", { protected: false, confirm: true }, unprotect, 403],
  ["盤面の未設定", "POST", "/api/workspaces/reef/publish", { repo: "octo/reef" }, identityMissing, 503],
  ["registry が読めない", "POST", "/api/workspaces", register, unreadable, 503],
  ["保存は済み、後の手順が残った", "PATCH", "/api/workspaces/reef", { head_repo: "acme/fork", confirm: true }, notSent, 502, { saved: true }],
  ["名乗らない", "POST", "/api/profiles", profile, pushFailed, 502],
])("HTTP: %s", async (_kind, method, path, body, err, status, carried) => {
  t = await bootRefusing(err);

  const res = await api(t.baseUrl, method, path, body);

  expect(res.status).toBe(status);
  expect(res.json).toEqual({ error: err.message, ...carried });
});

const agentArgs = { name: "tako", authority: "standard", provider: "anthropic", description: "d", skills: ["*"], system_prompt: "p" };

// 書き込みの tool はどれも、前置きか案内のつく行に1度は出る: 写しを通し忘れた tool の失敗は、SDK が文のまま返す。
// 削除の確認と保存済みは管理MCP からは届かない —— 削除の扉が無く、出元 repo の設定はこの面では返せない確認が要る(ADR 0088)—— ので、
// 届いたときの返し方だけを言う。使用中の checkout の確認は register が受け取り、確認を立てた出し直しも断られたときだけここに届く
it.each<[kind: string, tool: string, args: Record<string, unknown>, err: Error, text: string]>([
  ["直せば通る", "create_profile", profile, new InvalidAuthorityProfileNameError("risky", "taken"), 'invalid authority profile name "risky": taken'],
  ["対象が無い", "update_agent", agentArgs, new UnknownAgentError("tako"), "unknown agent: tako"],
  [
    "確認が要る(危険な値)", "update_profile", { name: "risky" }, dangerous,
    "dangerous values (merge_auto_if_ci_green, assignable_to_wildcard) require human confirmation; confirm and save this in the WebUI's settings screen.",
  ],
  ["確認が要る(使用中の checkout)", "create_workspace", register, inUse, `registry upstream error: ${inUse.message}`],
  ["確認が要る(削除)", "update_agent", agentArgs, new DeletionConfirmationRequiredError("agent", "tako"), 'registry upstream error: deleting agent "tako" requires human confirmation'],
  ["塞がっている", "update_agent", agentArgs, builtIn, builtIn.message],
  ["宣言が変わった", "update_workspace", { name: "reef", instruction_paths: [] }, pathsChanged, pathsChanged.message],
  ["確認でも通らない", "update_workspace", { name: "reef", protected: false }, unprotect, unprotect.message],
  ["盤面の未設定", "publish_workspace", { name: "reef", repo: "octo/reef" }, identityMissing, `registry configuration missing: ${identityMissing.message}`],
  ["registry が読めない", "create_agent", agentArgs, unreadable, unreadable.message],
  ["保存は済み、後の手順が残った", "update_workspace", { name: "reef" }, notSent, `registry upstream error: ${notSent.message}`],
  ["名乗らない", "create_agent", agentArgs, pushFailed, `registry upstream error: ${pushFailed.message}`],
  ["名乗らない", "create_profile", profile, pushFailed, `registry upstream error: ${pushFailed.message}`],
  ["名乗らない", "create_workspace", register, pushFailed, `registry upstream error: ${pushFailed.message}`],
])("管理MCP: %s —— %s", async (_kind, tool, args, err, text) => {
  t = await bootRefusing(err);
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({ name: tool, arguments: args });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(text);
  } finally {
    await client.close();
  }
});

// 着地先を提案できるときの文は tests/management-mcp.test.ts が言う
it("管理MCP: register は使用中の checkout の確認を立てて登録し、設定の警告を結果に載せる", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async (input) => {
        if (input.mode === "register" && input.confirm) return "/srv/reef";
        throw inUseWithWarning;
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
