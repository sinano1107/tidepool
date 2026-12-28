import { afterEach, expect, it, vi } from "vitest";
import { BuiltInAgentNotEditableError } from "../src/agent-create.js";
import { UnreadableRefError } from "../src/git.js";
import { createBehaviorCandidate, proposeMemoryChange } from "../src/memory.js";
import { ShallowRepositoryError } from "../src/pickup-predicates.js";
import type { CreateProfileInput, UpdateProfileInput } from "../src/profile-create.js";
import { ProfileConfirmationRequiredError } from "../src/profile-create.js";
import { InvalidAllowedDomainError, InvalidWorkspaceNameError, loadRegistry } from "../src/registry.js";
import { RegistryPushFailedError } from "../src/registry-write.js";
import { RepoAccessMissingError, RepoCredentialError } from "../src/repo-access.js";
import { logDecision, registerTask } from "../src/tasks.js";
import {
  BoardStateOverlapError,
  type CreateWorkspaceInput,
  GitHubIdentityMissingError,
  LeftoverWorkspaceStateError,
  LiveCheckoutSignalsError,
  OrphanCheckoutMismatchError,
  PublishUnreadableRefError,
  type PublishWorkspaceInput,
  type UpdateWorkspaceInput,
  updateWorkspace,
  WorkspaceAlreadyPublishedError,
  WorkspaceConfirmationRequiredError,
  WorkspaceRegistryUnprotectError,
} from "../src/workspace-create.js";
import { fixtureMemoryWrites } from "./declared.js";
import { FakeDraftClient, FakeGitHubClient } from "./fakes.js";
import {
  api,
  bootTidepool,
  HOUR,
  HUMAN_WEBUI,
  holdChildren,
  makeWorkspace,
  managementMcpClient,
  queueChild,
  queueWork,
  registerQuestion,
  registerWork,
  type Tidepool,
} from "./harness.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

let t: Tidepool;
afterEach(() => t?.stop());

const readToolNames = [
  "get_task",
  "list_board",
  "list_queue",
  "list_your_tasks",
  "read_decision_log",
];

function readToolPayload(result: any): unknown {
  return JSON.parse(result.content[0].text);
}

it("管理MCP 自身は無認証リクエストを 401 で拒否する(issue #191 / ADR 0036)", async () => {
  t = await bootTidepool();
  const res = await fetch(`${t.baseUrl}/admin-mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(res.status).toBe(401);
});

it("管理MCP の initialize は人間面の義手モデル instructions を返す(issue #191)", async () => {
  t = await bootTidepool();
  const client = await managementMcpClient(t.baseUrl);
  try {
    expect(client.getInstructions()).toContain("You are connected to the Management MCP");
    expect(client.getInstructions()).toContain("question task, which only a human may");
  } finally {
    await client.close();
  }
});

it("instructions は危険な値の確認を人間に求める prose を持たず、WebUI 専用の扉である旨だけを書く(issue #267 / ADR 0088)", async () => {
  t = await bootTidepool();
  const client = await managementMcpClient(t.baseUrl);
  try {
    const instructions = client.getInstructions();
    expect(instructions).not.toContain("confirm a dangerous");
    expect(instructions).toContain("WebUI's settings screen");
  } finally {
    await client.close();
  }
});

it("update_workspace は confirm を持たず、危険な値は WebUI への案内つき tool error で拒まれる(issue #267 / ADR 0088)", async () => {
  const calls: UpdateWorkspaceInput[] = [];
  t = await bootTidepool({
    workspaceAdmin: {
      update: async (input) => {
        calls.push(input);
        if (input.confirm !== true) {
          throw new WorkspaceConfirmationRequiredError(input.name, ["review_allowed_commands_set"]);
        }
      },
    },
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const unconfirmed: any = await client.callTool({
      name: "update_workspace",
      arguments: { name: "lagoon", review_allowed_commands: ["npm test"] },
    });
    expect(unconfirmed.isError).toBe(true);
    expect(unconfirmed.content[0].text).toContain("review_allowed_commands_set");
    expect(unconfirmed.content[0].text).toContain("WebUI's settings screen");

    // 扉の zod スキーマは confirm を知らない — 忍ばせると未知の引数として拒まれ、ドメインに届かない(issue #1075)
    const smuggled: any = await client.callTool({
      name: "update_workspace",
      arguments: { name: "lagoon", review_allowed_commands: ["npm test"], confirm: true },
    });
    expect(smuggled.isError).toBe(true);
    expect(smuggled.content[0].text).toContain("confirm");
    expect(calls).toEqual([{ name: "lagoon", review_allowed_commands: ["npm test"] }]);

    const { tools } = await client.listTools();
    expect((tools.find((tool) => tool.name === "update_workspace") as any).inputSchema.properties.confirm).toBeUndefined();
  } finally {
    await client.close();
  }
});

// ADR 0395 決定2 / ADR 0088: 出元 repo の差し替えは危険な値で、確認の無いこの扉では買えない。検査に落ちる値は検査の文で拒む
it("update_workspace の出元 repo の差し替えは危険な値として WebUI へ案内され、検査に落ちる値はその理由で拒まれる", async () => {
  const checkout = await makeWorkspace("lagoon");
  const registryDir = await makeRegistry({
    "workspaces.yaml": `lagoon:\n  path: ${JSON.stringify(checkout.path)}\n  repo: https://github.com/acme/lagoon.git\n`,
  });
  const github = new FakeGitHubClient();
  github.scriptRepositoryIdAndParent("acme/fork", "acme/lagoon");
  const registry = { dir: registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME };
  t = await bootTidepool({ workspaceAdmin: { update: (input) => updateWorkspace(input, { db: t.db, clock: t.clock, github, registry, workspacesBaseDir: t.dir }) } });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const replaced: any = await client.callTool({ name: "update_workspace", arguments: { name: "lagoon", head_repo: "acme/fork" } });
    expect(replaced.isError).toBe(true);
    expect(replaced.content[0].text).toBe("dangerous values (head_repo_set) require human confirmation; confirm and save this in the WebUI's settings screen.");

    const unreadable: any = await client.callTool({ name: "update_workspace", arguments: { name: "lagoon", head_repo: "acme/private-fork" } });
    expect(unreadable.isError).toBe(true);
    expect(unreadable.content[0].text).toBe(
      "the parent of head repo acme/private-fork could not be read from GitHub, so it is refused (gh: Not Found (HTTP 404) for repos/acme/private-fork). Install the App on its owner and try again.",
    );
    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon?.head_repo).toBeUndefined();
  } finally {
    await client.close();
  }
});

it("origin による保護の解除は管理 MCP の tool error になる", async () => {
  const refusal = new WorkspaceRegistryUnprotectError("registry-edit", { reason: "unreadable_registry_origin" });
  t = await bootTidepool({ workspaceAdmin: { update: async () => { throw refusal; } } });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "update_workspace",
      arguments: { name: "registry-edit", protected: false },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(refusal.message);
  } finally {
    await client.close();
  }
});

it("update_workspace の allowed_domains は非空だと危険な値として拒まれる(issue #321 / #267)", async () => {
  const calls: UpdateWorkspaceInput[] = [];
  t = await bootTidepool({
    workspaceAdmin: {
      update: async (input) => {
        calls.push(input);
        if (input.allowed_domains?.length) {
          throw new WorkspaceConfirmationRequiredError(input.name, ["allowed_domains_set"]);
        }
      },
    },
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "update_workspace",
      arguments: {
        name: "lagoon",
        allowed_domains: ["registry.npmjs.org"],
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("allowed_domains_set");
    expect(result.content[0].text).toContain("WebUI's settings screen");
    expect(calls).toEqual([
      { name: "lagoon", allowed_domains: ["registry.npmjs.org"] },
    ]);
  } finally {
    await client.close();
  }
});

it("update_workspace の不正 allowed_domains は registry 文法エラーとして返す(issue #321)", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      update: async () => {
        throw new InvalidAllowedDomainError("100.100.100.100", "IP literals are not allowed");
      },
    },
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "update_workspace",
      arguments: {
        name: "lagoon",
        allowed_domains: ["100.100.100.100"],
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'invalid allowed_domains entry "100.100.100.100": IP literals are not allowed',
    );
  } finally {
    await client.close();
  }
});

// ADR 0066 決定8 / issue #285: 扉は3枚すべて —— workspace 系の動詞だけを
// 非対称にする根拠がない(義手モデルの下では帰属はどちらも人間である)。
it("publish_workspace は宛先ごとオーケストレーションへ渡り、拒否は tool error になる", async () => {
  const published = vi.fn(async (input: PublishWorkspaceInput) => {
    if (input.repo === "https://github.com/sinano1107/taken.git") {
      throw new WorkspaceAlreadyPublishedError(input.name, input.repo);
    }
    return "published main";
  });
  t = await bootTidepool({ workspaceAdmin: { publish: published } });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["publish_workspace"]));

    const ok: any = await client.callTool({
      name: "publish_workspace",
      arguments: { name: "sandbox", repo: "https://github.com/sinano1107/sandbox.git" },
    });
    expect(ok.isError ?? false).toBe(false);
    expect(JSON.parse(ok.content[0].text)).toEqual({ message: "published main" });
    expect(published).toHaveBeenCalledWith({
      name: "sandbox",
      repo: "https://github.com/sinano1107/sandbox.git",
    });

    const refused: any = await client.callTool({
      name: "publish_workspace",
      arguments: { name: "sandbox", repo: "https://github.com/sinano1107/taken.git" },
    });
    expect(refused.isError).toBe(true);
    // 拒否は呼び出し側の状態の問題であって盤面の故障ではない —— 「registry upstream
    // error」に混ぜず、案内そのものを読ませる(create の扉と同じ族分け)
    expect(refused.content[0].text).toBe(
      'workspace "sandbox" already declares a remote source of truth (repo: https://github.com/sinano1107/taken.git)',
    );
  } finally {
    await client.close();
  }
});

// ADR 0068 が直す実害の本体: トリアージ中に list_queue を読んだエージェントに
// 「キューは流れている」と見えていた。MCP にはバナーの補完チャネルが無いので、
// 停止理由は同じ1読みの envelope に載るしかない。
it("list_queue の envelope は盤面全体の停止を1回で答え、行は todo のまま(ADR 0068)", async () => {
  t = await bootTidepool();
  const task = queueWork(t, "waits for the triage session to close");
  await api(t.baseUrl, "POST", "/api/triage/start");

  const client = await managementMcpClient(t.baseUrl);
  try {
    const queue: any = readToolPayload(await client.callTool({ name: "list_queue", arguments: {} }));
    expect(queue.halts).toEqual([{ kind: "triage" }]);
    expect(queue.tasks.find((x: any) => x.id === task.id).status).toBe("todo");
  } finally {
    await client.close();
  }
});

it("管理MCP は5つの純読取 board tool を発見する(issue #191)", async () => {
  t = await bootTidepool();
  const client = await managementMcpClient(t.baseUrl);
  try {
    const { tools } = await client.listTools();
    expect(tools.filter((tool) => readToolNames.includes(tool.name)).map((tool) => tool.name).sort()).toEqual(
      readToolNames,
    );
  } finally {
    await client.close();
  }
});

it("workspaceAdmin の create / list / update を管理MCP から利用できる(issue #193)", async () => {
  const created = vi.fn(async () => "/mnt/workspaces/harbor");
  const updated = vi.fn(async () => {});
  t = await bootTidepool({
    workspaceAdmin: {
      create: created,
      list: () => ({
        workspaces: [
          { name: "tidepool", path: "/work/tidepool", repo: "owner/tidepool", branch: "main", protected: true, protectionReason: "registry_repository" },
        ],
        workspacesBaseDir: { path: "/mnt/workspaces", source: "configured" as const },
      }),
      update: updated,
    },
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["create_workspace", "list_workspaces", "update_workspace"]),
    );

    const create: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "harbor", mode: "register", path: "/work/harbor" },
    });
    expect(create.isError ?? false).toBe(false);
    // ADR 0082 決定1: MCP は「見せてから決める」形を持てない —— 着地したパスを
    // 結果で返すことがその代わりである
    expect(readToolPayload(create)).toEqual({ path: "/mnt/workspaces/harbor" });
    expect(created).toHaveBeenCalledWith({
      name: "harbor",
      mode: "register",
      path: "/work/harbor",
    });

    const list: any = await client.callTool({ name: "list_workspaces", arguments: {} });
    expect(readToolPayload(list)).toEqual({
      workspaces: [
        { name: "tidepool", path: "/work/tidepool", repo: "owner/tidepool", branch: "main", protected: true, protectionReason: "registry_repository" },
      ],
      workspacesBaseDir: { path: "/mnt/workspaces", source: "configured" },
    });

    const update: any = await client.callTool({
      name: "update_workspace",
      arguments: { name: "tidepool", notes: "production board", protected: true },
    });
    expect(update.isError ?? false).toBe(false);
    expect(readToolPayload(update)).toEqual({});
    expect(updated).toHaveBeenCalledWith({ name: "tidepool", notes: "production board", protected: true });
  } finally {
    await client.close();
  }
});

it("agentAdmin と profileAdmin の操作を管理MCP から利用できる(issue #193)", async () => {
  const createAgent = vi.fn(async () => {});
  const updateAgent = vi.fn(async () => {});
  const createProfile = vi.fn(async () => {});
  const updateProfile = vi.fn(async () => {});
  t = await bootTidepool({
    agentAdmin: {
      create: createAgent,
      list: () => [],
      update: updateAgent,
      authorityProfiles: () => ["standard"],
    },
    profileAdmin: { create: createProfile, list: () => [], update: updateProfile },
  });
  const client = await managementMcpClient(t.baseUrl);
  const agent = {
    name: "navigator",
    authority: "standard",
    provider: "anthropic",
    description: "plans navigational work",
    skills: ["@workspace"],
    system_prompt: "Follow the charts.",
  };
  const { system_prompt, ...agentFields } = agent;
  const profile = {
    name: "cautious",
    guidance: "Ask before broad changes.",
    assignable_to: ["navigator"],

    merge: "escalate",
    outward_ceiling: "external_write",
  };
  try {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "create_agent",
        "list_agents",
        "update_agent",
        "create_profile",
        "list_profiles",
        "update_profile",
      ]),
    );

    expect(readToolPayload(await client.callTool({ name: "create_agent", arguments: agent }))).toEqual({});
    expect(createAgent).toHaveBeenCalledWith({ ...agentFields, systemPrompt: system_prompt });
    expect(readToolPayload(await client.callTool({ name: "list_agents", arguments: {} }))).toEqual({
      agents: [],
      orphan_tiers: [],
      authority_profiles: ["standard"],
    });
    expect(readToolPayload(await client.callTool({ name: "update_agent", arguments: agent }))).toEqual({});
    expect(updateAgent).toHaveBeenCalledWith({ ...agentFields, systemPrompt: system_prompt });

    expect(readToolPayload(await client.callTool({ name: "create_profile", arguments: profile }))).toEqual({});
    // 扉は確認引数を持たない(issue #267 / ADR 0088) — そのまま素通しする
    expect(createProfile).toHaveBeenCalledWith(profile);
    expect(readToolPayload(await client.callTool({ name: "list_profiles", arguments: {} }))).toEqual({ profiles: [] });
    expect(readToolPayload(await client.callTool({ name: "update_profile", arguments: profile }))).toEqual({});
    expect(updateProfile).toHaveBeenCalledWith(profile);
  } finally {
    await client.close();
  }
});

it("管理MCP の update_agent も組み込みを編集できない —— 入口の拒否であって上流の失敗ではない(ADR 0117 決定2)", async () => {
  const update = vi.fn(async () => {
    throw new BuiltInAgentNotEditableError("fugu");
  });
  t = await bootTidepool({
    agentAdmin: { create: async () => {}, list: () => [], update, authorityProfiles: () => [] },
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const denied: any = await client.callTool({
      name: "update_agent",
      arguments: {
        name: "fugu",
        authority: "standard",
        provider: "anthropic",
        description: "my own auditor",
        skills: ["@workspace"],
        system_prompt: "",
      },
    });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain("built-in");
    // fallback の "registry upstream error" は盤面側の障害の顔 —— そこへ落ちると
    // 「同名を作れば shadow できる」という次の一手が読み取れない
    expect(denied.content[0].text).not.toContain("registry upstream error");
  } finally {
    await client.close();
  }
});

it("管理MCP は危険な profile の確認を持たず、常にドメインの門へ突き当たる(issue #267 / ADR 0088)", async () => {
  // 判定と拒否はドメイン側(ADR 0061 決定1)。扉はもう確認フラグを持たない —
  // 常に素通しで呼び(confirmDangerous は undefined のまま)、
  // ProfileConfirmationRequiredError を理由コード + WebUI への案内つき
  // tool error に写すことだけがこの扉の仕事
  const create = vi.fn(async (input: CreateProfileInput) => {
    if (input.confirmDangerous !== true) {
      throw new ProfileConfirmationRequiredError(input.name, ["assignable_to_wildcard"]);
    }
  });
  t = await bootTidepool({ profileAdmin: { create } });
  const client = await managementMcpClient(t.baseUrl);
  const dangerous = {
    name: "unrestricted",
    guidance: "operate broadly",
    assignable_to: ["*"],

    merge: "escalate",
    outward_ceiling: "read",
  };
  try {
    const denied: any = await client.callTool({ name: "create_profile", arguments: dangerous });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain("assignable_to_wildcard");
    expect(denied.content[0].text).toContain("WebUI's settings screen");
    // registryToolError の既知分類に入っていること — fallback の
    // "registry upstream error" は盤面側の障害の顔なので、確認要求がそこへ
    // 落ちたら「WebUI で確認すれば通る」が読み取れない
    expect(denied.content[0].text).not.toContain("registry upstream error");
    // 扉は同意を捏造しない — 確認なしの呼びは confirmDangerous を持たずに届く
    expect(create).toHaveBeenCalledWith(dangerous);
    create.mockClear();

    // 扉の zod スキーマは confirm_dangerous を知らない — 忍ばせると未知の引数として
    // 拒まれ、ドメインに届かない(issue #1075)
    const smuggled: any = await client.callTool({
      name: "create_profile",
      arguments: { ...dangerous, confirm_dangerous: true },
    });
    expect(smuggled.isError).toBe(true);
    expect(smuggled.content[0].text).toContain("confirm_dangerous");
    expect(create).not.toHaveBeenCalled();

    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "create_profile")?.description).not.toContain("confirm");
    expect(
      (tools.find((tool) => tool.name === "create_profile") as any).inputSchema.properties.confirm_dangerous,
    ).toBeUndefined();
  } finally {
    await client.close();
  }
});

it("管理MCP はWebUIと同じregistry失敗をtool errorへ変換する(issue #193)", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async (input) => {
        if (input.name === "push-failed") throw new RegistryPushFailedError("non-fast-forward");
        if (input.name === "invalid") throw new InvalidWorkspaceNameError(input.name, "bad characters");
        if (input.name === "overlap") throw new BoardStateOverlapError("workspace overlaps board state");
        if (input.name === "missing-identity") throw new GitHubIdentityMissingError();
        if (input.name === "no-repo-access") throw new RepoAccessMissingError("grant it with: gh api -X PUT ...");
        if (input.name === "leftover") throw new LeftoverWorkspaceStateError(input.name, "Put the entry back");
        if (input.name === "credential") throw new RepoCredentialError("the repository https://github.com/a/b carries a credential in its URL.");
        if (input.name === "shallow") throw new ShallowRepositoryError("/work/shallow");
        if (input.name === "orphan") throw new OrphanCheckoutMismatchError("/work/orphan", "its 'origin' is absent, expected a/b");
        throw new Error("registry remote unavailable");
      },
      update: async () => {
        throw new WorkspaceConfirmationRequiredError("production", ["unprotect"]);
      },
      publish: async () => {
        throw new PublishUnreadableRefError(new UnreadableRefError("git could not read a ref in /work/harbor"));
      },
      list: () => {
        throw new Error("registry read failed");
      },
    },
    agentAdmin: {
      list: () => {
        throw new Error("registry read failed");
      },
    },
    profileAdmin: {
      list: () => {
        throw new Error("registry read failed");
      },
    },
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    // registry の push 失敗(ADR 0052 決定1)は他の「registry upstream error」と
    // 同じ扱いに畳む — busy という状態自体が worktree 化で消えた(issue #210)
    const pushFailed: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "push-failed", mode: "register", path: "/work/harbor" },
    });
    expect(pushFailed.isError).toBe(true);
    expect(pushFailed.content[0].text).toContain("registry upstream error");

    const invalid: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "invalid", mode: "register", path: "/work/invalid" },
    });
    expect(invalid.content[0].text).toContain('invalid workspace name "invalid"');

    const overlap: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "overlap", mode: "register", path: "/work/overlap" },
    });
    expect(overlap.content[0].text).toContain("workspace overlaps board state");

    const missingIdentity: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "missing-identity", mode: "register", path: "/work/missing-identity" },
    });
    expect(missingIdentity.content[0].text).toContain("registry configuration missing");

    // ADR 0067: repo アクセス不足の案内は、盤面の故障(registry upstream error)に
    // 畳まれずそのまま届く —— 人間が読んで実行する一行だからである
    const noRepoAccess: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "no-repo-access", mode: "register", path: "/work/no-repo-access" },
    });
    expect(noRepoAccess.content[0].text).toContain("gh api -X PUT");

    // ADR 0401 決定5: 残った行の拒否は出口の文ごと届く —— 盤面の故障に畳まない
    const leftover: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "leftover", mode: "create" },
    });
    expect(leftover.isError).toBe(true);
    expect(leftover.content[0].text).toContain('workspace "leftover" cannot be registered');
    expect(leftover.content[0].text).not.toContain("registry upstream error");

    // ADR 0406: 資格情報の拒否は入力の誤りで、盤面の故障に畳まない
    const credential: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "credential", mode: "clone", repo: "https://github.com/a/b" },
    });
    expect(credential.isError).toBe(true);
    expect(credential.content[0].text).toContain("carries a credential");
    expect(credential.content[0].text).not.toContain("registry upstream error");

    // ADR 0411 決定5: shallow の拒否は `git fetch --unshallow` で直せる入力の問題で、盤面の故障に畳まない
    const shallow: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "shallow", mode: "register", path: "/work/shallow" },
    });
    expect(shallow.isError).toBe(true);
    expect(shallow.content[0].text).toContain("git fetch --unshallow");
    expect(shallow.content[0].text).not.toContain("registry upstream error");

    // ADR 0087 決定5: 整合しない孤児 checkout は register で拾うか帯域外で片付ければ通る —— 盤面の故障に畳まない
    const orphan: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "orphan", mode: "clone", repo: "https://github.com/a/b" },
    });
    expect(orphan.isError).toBe(true);
    expect(orphan.content[0].text).toBe(
      "/work/orphan already holds a checkout that does not match this creation (its 'origin' is absent, expected a/b) — register it with the register mode, or move it aside by hand",
    );

    // ADR 0427 決定3: 読めない ref は扉の拒否で、直すのは手元の checkout —— 盤面の故障に畳まない
    const unreadableRef: any = await client.callTool({
      name: "publish_workspace",
      arguments: { name: "harbor", repo: "https://github.com/a/b" },
    });
    expect(unreadableRef.isError).toBe(true);
    expect(unreadableRef.content[0].text).toBe("git could not read a ref in /work/harbor");

    const upstream: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "upstream", mode: "register", path: "/work/upstream" },
    });
    expect(upstream.content[0].text).toContain("registry upstream error");

    const protectedWorkspace: any = await client.callTool({
      name: "update_workspace",
      arguments: { name: "production", protected: false },
    });
    expect(protectedWorkspace.isError).toBe(true);
    expect(protectedWorkspace.content[0].text).toContain("unprotect");

    for (const name of ["list_workspaces", "list_agents", "list_profiles"]) {
      const result: any = await client.callTool({ name, arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("registry upstream error");
    }
  } finally {
    await client.close();
  }
});

it("管理MCP の読取 tool は盤面データを返して DB を変えない(issue #191)", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "management MCP read fixture");
  const client = await managementMcpClient(t.baseUrl);
  try {
    // harness の db は setup 専用。read tool の呼び出し前に共有 connection を
    // read-only にし、書き込みを試みる tool は正常 result を返せない形で検出する。
    t.db.pragma("query_only = ON");
    const { tools } = await client.listTools();
    const readTools = tools.filter((tool) => readToolNames.includes(tool.name));
    const results = await Promise.all(
      readTools.map((tool) =>
        client.callTool({
          name: tool.name,
          arguments: tool.name === "get_task" ? { task_id: task.id } : {},
        }),
      ),
    );

    expect(results.every((result) => result.isError !== true)).toBe(true);
    const resultByName = new Map(readTools.map((tool, index) => [tool.name, results[index]]));
    expect(readToolPayload(resultByName.get("list_board"))).toEqual({
      tasks: expect.arrayContaining([expect.objectContaining({ id: task.id, title: task.title })]),
    });
    expect(readToolPayload(resultByName.get("get_task"))).toEqual(
      expect.objectContaining({ id: task.id, events: expect.any(Array) }),
    );
    expect(readToolPayload(resultByName.get("read_decision_log"))).toEqual(
      expect.objectContaining({ entries: expect.any(Array), cursor: expect.any(Number) }),
    );
  } finally {
    await client.close();
  }
});

it.each([
  ["未完の子を持つ親", "blocked"],
  ["兄弟の question に held された子", "held"],
  ["どちらでもない todo", "todo"],
])("get_task は %s の導出した status と accepted・registrant を GET /api/tasks/:id と同じに返す(issue #1190)", async (situation, status) => {
  t = await bootTidepool();
  const subject = queueWork(t, "get_task presents status");
  let targetId = subject.id;
  if (situation === "未完の子を持つ親") queueChild(t, "unfinished child", subject.id);
  if (situation === "兄弟の question に held された子") {
    targetId = queueChild(t, "held child", subject.id).id;
    holdChildren(t, subject.id);
  }
  const client = await managementMcpClient(t.baseUrl);
  try {
    const viaMcp: any = readToolPayload(await client.callTool({ name: "get_task", arguments: { task_id: targetId } }));
    const viaHttp = (await api(t.baseUrl, "GET", `/api/tasks/${targetId}`)).json;

    expect(viaHttp.status).toBe(status);
    expect(viaMcp).toMatchObject({ status, accepted: viaHttp.accepted, registrant: viaHttp.registrant });
    expect(viaMcp).toHaveProperty("accepted");
    expect(viaMcp).toHaveProperty("registrant");
  } finally {
    await client.close();
  }
});

it("管理MCP は issue-backed content を保存済みプレースホルダーのまま返す(issue #191)", async () => {
  t = await bootTidepool();
  const issueTask = registerTask(
    t.db,
    { type: "work", workspace: "tidepool", github_issue_number: 49 },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({ name: "list_board", arguments: {} });
    expect(readToolPayload(result)).toEqual({
      tasks: expect.arrayContaining([
        expect.objectContaining({
          id: issueTask.id,
          title: "#49",
          github_issue_number: 49,
        }),
      ]),
    });
  } finally {
    await client.close();
  }
});

it("register_task は人間名義かつ mcp origin で work task を登録する(issue #192)", async () => {
  t = await bootTidepool();
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "register_task",
      arguments: {
        type: "work",
        title: "index the tide charts",
        purpose: "make historical tides searchable",
        completion_criteria: "a query returns chart rows",
      },
    });

    expect(result.isError ?? false, JSON.stringify(result)).toBe(false);
    const task = readToolPayload(result) as { id: string };
    const events = (await client.callTool({ name: "get_task", arguments: { task_id: task.id } })) as any;
    expect(readToolPayload(events)).toEqual(
      expect.objectContaining({
        events: expect.arrayContaining([
          expect.objectContaining({ kind: "task_registered", actor_id: "human", origin: "mcp" }),
        ]),
      }),
    );
  } finally {
    await client.close();
  }
});

it("answer_question は人間名義かつ mcp origin で question を回答する(issue #192)", async () => {
  t = await bootTidepool();
  const question = registerQuestion(t, {
    title: "which tide gauge?",
    purpose: "choose the data source",
    completion_criteria: "one source is selected",
    question: [{ title: "source", options: ["NOAA", "JMA"], recommendation: "JMA" }],
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "answer_question",
      arguments: { task_id: question.id, answers: ["JMA"] },
    });

    expect(result.isError ?? false).toBe(false);
    expect(readToolPayload(result)).toEqual(expect.objectContaining({ id: question.id, status: "done" }));
    const events = (await client.callTool({ name: "get_task", arguments: { task_id: question.id } })) as any;
    expect(readToolPayload(events)).toEqual(
      expect.objectContaining({
        events: expect.arrayContaining([
          expect.objectContaining({ kind: "question_answered", actor_id: "human", origin: "mcp" }),
        ]),
      }),
    );
  } finally {
    await client.close();
  }
});

it("answer_question は HTTP と同じ回答の schema を使い、空文字の回答を断って question を open のまま残す(issue #1310)", async () => {
  t = await bootTidepool();
  const question = registerQuestion(t, {
    title: "which tide gauge?",
    purpose: "choose the data source",
    completion_criteria: "one source is selected",
    question: [{ title: "source", options: ["NOAA", "JMA"], recommendation: "JMA" }],
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({ name: "answer_question", arguments: { task_id: question.id, answers: [""] } });
    expect(result.isError).toBe(true);
    const got: any = readToolPayload(await client.callTool({ name: "get_task", arguments: { task_id: question.id } }));
    expect(got).toMatchObject({ status: "todo", question_answer: null });
  } finally {
    await client.close();
  }
});

it("answer_question の結果は assignee 未指定の question を直後の get_task と同じ解決で返す(issue #1220)", async () => {
  t = await bootTidepool();
  const question = registerQuestion(t, {
    title: "which tide gauge?",
    purpose: "choose the data source",
    completion_criteria: "one source is selected",
    question: [{ title: "source", options: ["NOAA", "JMA"], recommendation: "JMA" }],
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const answered: any = readToolPayload(
      await client.callTool({ name: "answer_question", arguments: { task_id: question.id, answers: ["JMA"] } }),
    );
    const got: any = readToolPayload(await client.callTool({ name: "get_task", arguments: { task_id: question.id } }));

    expect(answered).toMatchObject({ status: "done", assignee: "human", raw_assignee: null });
    expect({ status: answered.status, assignee: answered.assignee, raw_assignee: answered.raw_assignee }).toEqual({
      status: got.status,
      assignee: got.assignee,
      raw_assignee: got.raw_assignee,
    });
  } finally {
    await client.close();
  }
});

it("cancel_task は人間名義かつ mcp origin で human task を cancel する(issue #192)", async () => {
  t = await bootTidepool();
  const task = queueWork(t, "retire the old tide gauge");
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "cancel_task",
      arguments: { task_id: task.id, reason: "the upstream data source closed" },
    });

    expect(result.isError ?? false).toBe(false);
    expect(readToolPayload(result)).toEqual(expect.objectContaining({ id: task.id, status: "cancelled" }));
    const events = (await client.callTool({ name: "get_task", arguments: { task_id: task.id } })) as any;
    expect(readToolPayload(events)).toEqual(
      expect.objectContaining({
        events: expect.arrayContaining([
          expect.objectContaining({ kind: "task_cancelled_directly", actor_id: "human", origin: "mcp" }),
        ]),
      }),
    );
  } finally {
    await client.close();
  }
});

it("register_task と cancel_task の結果は assignee 未指定のタスクを解決された assignee と raw_assignee で返す(issue #1215)", async () => {
  t = await bootTidepool();
  // 登録は pickup の契機なので(ADR 0119 決定2)、slot を埋めて行を取り消せる todo のまま置く
  queueWork(t, "occupies the slot");
  await t.clock.advance(HOUR);
  const client = await managementMcpClient(t.baseUrl);
  try {
    const registered = readToolPayload(
      await client.callTool({
        name: "register_task",
        arguments: { type: "work", title: "unset work", purpose: "resolve on every mouth", completion_criteria: "done" },
      }),
    ) as { id: string };
    expect(registered).toMatchObject({ assignee: "fake-worker", raw_assignee: null });

    const cancelled = readToolPayload(await client.callTool({ name: "cancel_task", arguments: { task_id: registered.id } }));
    expect(cancelled).toMatchObject({ status: "cancelled", assignee: "fake-worker", raw_assignee: null });
  } finally {
    await client.close();
  }
});

it("edit_task は人間名義かつ mcp origin で未消費フィールドを更新する(issue #192)", async () => {
  t = await bootTidepool();
  const task = queueWork(t, "index tide charts");
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "edit_task",
      arguments: { task_id: task.id, title: "index historic tide charts", review_by: ["security"] },
    });

    expect(result.isError ?? false).toBe(false);
    expect(readToolPayload(result)).toEqual(
      expect.objectContaining({ id: task.id, title: "index historic tide charts", review_by: ["security"] }),
    );
    const events = (await client.callTool({ name: "get_task", arguments: { task_id: task.id } })) as any;
    expect(readToolPayload(events)).toEqual(
      expect.objectContaining({
        events: expect.arrayContaining([
          expect.objectContaining({ kind: "task_edited", actor_id: "human", origin: "mcp" }),
        ]),
      }),
    );
  } finally {
    await client.close();
  }
});

it("decompose_task は人間名義かつ mcp origin で子を一括登録する(issue #192)", async () => {
  t = await bootTidepool();
  const parent = queueWork(t, "modernize tide data");
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "decompose_task",
      arguments: {
        task_id: parent.id,
        reason: "the migration has two independently deployable parts",
        children: [
          {
            title: "import observations",
            purpose: "bring historic measurements into the new store",
            completion_criteria: "one month of data is queryable",
          },
          {
            title: "migrate query endpoint",
            purpose: "serve the imported observations",
            completion_criteria: "the endpoint returns the new records",
          },
        ],
      },
    });

    expect(result.isError ?? false, JSON.stringify(result)).toBe(false);
    const payload = readToolPayload(result) as { child_ids: string[]; parent_status: string };
    expect(payload.child_ids).toHaveLength(2);
    expect(payload.parent_status).toBe("blocked");
    const child = (await client.callTool({ name: "get_task", arguments: { task_id: payload.child_ids[0] } })) as any;
    expect(readToolPayload(child)).toEqual(
      expect.objectContaining({
        events: expect.arrayContaining([
          expect.objectContaining({ kind: "task_registered", actor_id: "human", origin: "mcp" }),
        ]),
      }),
    );
  } finally {
    await client.close();
  }
});

it("decompose_task は空の reason を protocol error ではなく domain tool error で拒否する(issue #192)", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "modernize tide data");
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "decompose_task",
      arguments: {
        task_id: parent.id,
        reason: "",
        children: [{ title: "import observations", purpose: "import data", completion_criteria: "data is queryable" }],
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("a decomposition requires a reason");
  } finally {
    await client.close();
  }
});

// ADR 0384 決定1 / #3415: 子の入力は workspace を持たず、未知の key は黙って落とさず拒む —— workspace の拒否は扉が持つので、未知の key だけの子で schema を釘にする
it("decompose_task は子の未知の key を拒み、子を登録しない", async () => {
  t = await bootTidepool();
  const parent = queueWork(t, "modernize tide data");
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "decompose_task",
      arguments: {
        task_id: parent.id,
        reason: "split",
        children: [{ title: "import observations", purpose: "import data", completion_criteria: "data is queryable", flavour: "salty" }],
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("flavour");
    expect((await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.parent_id === parent.id)).toEqual([]);
  } finally {
    await client.close();
  }
});

it("register_task は空の content を protocol error ではなく domain tool error で拒否する(issue #192)", async () => {
  t = await bootTidepool();
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "register_task",
      arguments: {
        type: "work",
        title: "",
        purpose: "make historical tides searchable",
        completion_criteria: "a query returns chart rows",
      },
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual(
      expect.objectContaining({
        kind: "invalid",
        error: "a task requires title, purpose, and completion_criteria unless it is issue-backed",
      }),
    );
  } finally {
    await client.close();
  }
});

it("管理MCP の complete_task はタスクブランチに応じた完了記録の要件を示す", async () => {
  t = await bootTidepool();
  const client = await managementMcpClient(t.baseUrl);
  try {
    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === "complete_task")!;
    expect(tool.description).toContain("requires completion_report and tree_context.verification");
    expect(tool.inputSchema.properties).toHaveProperty("completion_report");
    expect(tool.inputSchema.properties).toHaveProperty("tree_context");
  } finally {
    await client.close();
  }
});

it("complete_task は human assignee の task だけを mcp origin で完了する(issue #192)", async () => {
  t = await bootTidepool();
  const humanTask = await registerWork(t, "confirm the tide gauge licence", undefined, "human");
  const agentTask = registerTask(
    t.db,
    {
      type: "work",
      title: "agent-owned task",
      purpose: "exercise the completion gate",
      completion_criteria: "the management MCP refuses it",
      assignee: "fake-worker",
    },
    t.clock.now(),
    "fake-worker",
    "webui",
  );
  const client = await managementMcpClient(t.baseUrl);
  try {
    const done: any = await client.callTool({ name: "complete_task", arguments: { task_id: humanTask.id } });
    expect(done.isError ?? false).toBe(false);
    expect(readToolPayload(done)).toEqual(expect.objectContaining({ id: humanTask.id, status: "done" }));

    const rejected: any = await client.callTool({ name: "complete_task", arguments: { task_id: agentTask.id } });
    expect(rejected.isError).toBe(true);
    expect(rejected.content[0].text).toContain("only a human-assignee task can be completed here");

    const events = (await client.callTool({ name: "get_task", arguments: { task_id: humanTask.id } })) as any;
    expect(readToolPayload(events)).toEqual(
      expect.objectContaining({
        events: expect.arrayContaining([
          expect.objectContaining({ kind: "task_completed", actor_id: "human", origin: "mcp" }),
        ]),
      }),
    );
  } finally {
    await client.close();
  }
});

it("add_issue_comment は解決した workspace の GitHub issue にコメントを追記する(issue #192)", async () => {
  t = await bootTidepool({ workspace: { name: "tidepool", path: "/fake/path", repo: "acme/tidepool" } });
  t.github.scriptIssue(192, { title: "t", body: "b", comments: [] });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "add_issue_comment",
      arguments: {
        workspace: "tidepool",
        github_issue_number: 192,
        body: "## Completion criteria\n- the management API accepts task writes",
      },
    });

    expect(result.isError ?? false).toBe(false);
    expect(t.github.issueComments).toEqual([
      {
        ref: { path: "/fake/path", number: 192 },
        body: "## Completion criteria\n- the management API accepts task writes",
        repo: "acme/tidepool",
      },
    ]);
  } finally {
    await client.close();
  }
});

// ADR 0451 決定2: 記録できなかった扉の失敗は MCP でも tool error で返る
it("add_issue_comment は comment id を記録できなければ unrecorded の tool error を返す", async () => {
  t = await bootTidepool({ workspace: { name: "tidepool", path: "/fake/path", repo: "acme/tidepool" } });
  t.db.exec("DROP TABLE door_issue_comments");
  t.github.scriptIssue(192, { title: "t", body: "b", comments: [] });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({ name: "add_issue_comment", arguments: { workspace: "tidepool", github_issue_number: 192, body: "扉から足す" } });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ kind: "unrecorded" });
  } finally {
    await client.close();
  }
});

it("register_task は LLM 登録ゲートの suggested_comment を tool error に含める(issue #192)", async () => {
  const draftClient = new FakeDraftClient();
  draftClient.scriptInspection({
    ok: false,
    missing: "completion criteria are absent",
    suggested_comment: "## Completion criteria\n- the tide charts are searchable",
  });
  t = await bootTidepool({ workspace: { name: "tidepool", path: "/fake/path", repo: "acme/tidepool" }, draftClient });
  t.github.scriptIssue(192, { title: "vague tide work", body: "improve it", comments: [] });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "register_task",
      arguments: { type: "work", workspace: "tidepool", github_issue_number: 192 },
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual(
      expect.objectContaining({
        kind: "issue_rejected",
        suggested_comment: "## Completion criteria\n- the tide charts are searchable",
      }),
    );
  } finally {
    await client.close();
  }
});

it("cancel_task は open failure question を迂回できない(issue #192)", async () => {
  t = await bootTidepool();
  const task = queueWork(t, "failed tide migration");
  registerQuestion(t, {
    title: "failure",
    purpose: "the migration failed",
    completion_criteria: "a human answers",
    parent_id: task.id,
    question: [{ title: "retry or abandon?", options: ["retry", "abandon"], recommendation: "retry" }],
    question_kind: { kind: "failure", cancel_option: "abandon" },
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({ name: "cancel_task", arguments: { task_id: task.id } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("answer it first");
  } finally {
    await client.close();
  }
});

it("register_task は同じ issue reference の未決着二重登録を拒否する(issue #192)", async () => {
  t = await bootTidepool({ workspace: { name: "tidepool", path: "/fake/path", repo: "acme/tidepool" } });
  t.github.scriptIssue(192, { title: "tide task", body: "do it", comments: [] });
  const client = await managementMcpClient(t.baseUrl);
  const input = { type: "work", workspace: "tidepool", github_issue_number: 192 };
  try {
    const first: any = await client.callTool({ name: "register_task", arguments: input });
    expect(first.isError ?? false).toBe(false);
    const duplicate: any = await client.callTool({ name: "register_task", arguments: input });
    expect(duplicate.isError).toBe(true);
    expect(JSON.parse(duplicate.content[0].text)).toEqual(
      expect.objectContaining({ kind: "invalid", error: expect.stringContaining("already referenced") }),
    );
  } finally {
    await client.close();
  }
});

it("管理MCP の update_profile は部分パッチ(issue #266 / ADR 0086)", async () => {
  const update = vi.fn(async (input: UpdateProfileInput) => {
    if (input.merge === "auto_if_ci_green" && input.confirmDangerous !== true) {
      throw new ProfileConfirmationRequiredError(input.name, ["merge_auto_if_ci_green"]);
    }
  });
  t = await bootTidepool({ profileAdmin: { update } });
  const client = await managementMcpClient(t.baseUrl);
  try {
    // guidance だけのパッチ: 危険判定に現れるフィールドがないので確認は不要
    expect(
      readToolPayload(
        await client.callTool({ name: "update_profile", arguments: { name: "roamer", guidance: "Reworded." } }),
      ),
    ).toEqual({});
    expect(update).toHaveBeenCalledWith({ name: "roamer", guidance: "Reworded." });

    // 危険な値を書いたパッチはこの扉から通せない —— confirm_dangerous を
    // 忍ばせても zod スキーマに無いので拒まれ、ドメインに届かない(issue #1075)
    update.mockClear();
    const denied: any = await client.callTool({
      name: "update_profile",
      arguments: { name: "roamer", merge: "auto_if_ci_green" },
    });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain("merge_auto_if_ci_green");
    expect(denied.content[0].text).toContain("WebUI's settings screen");
    expect(update).toHaveBeenCalledWith({ name: "roamer", merge: "auto_if_ci_green" });
    update.mockClear();

    const smuggled: any = await client.callTool({
      name: "update_profile",
      arguments: { name: "roamer", merge: "auto_if_ci_green", confirm_dangerous: true },
    });
    expect(smuggled.isError).toBe(true);
    expect(smuggled.content[0].text).toContain("confirm_dangerous");
    expect(update).not.toHaveBeenCalled();

    // 空配列は安全側 — 確認なしで通る
    update.mockClear();
    expect(
      readToolPayload(
        await client.callTool({ name: "update_profile", arguments: { name: "roamer", assignable_to: [] } }),
      ),
    ).toEqual({});
    expect(update).toHaveBeenCalledWith({ name: "roamer", assignable_to: [] });

    // 省略の意味が tool description に書かれている(エージェントはこれだけを読む)
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "update_profile")?.description).toContain("left unchanged");
    expect(
      (tools.find((tool) => tool.name === "update_profile") as any).inputSchema.properties.confirm_dangerous,
    ).toBeUndefined();
  } finally {
    await client.close();
  }
});

it("管理MCP に registry リソースの削除 verb は無い(ADR 0088 / issue #205)", async () => {
  t = await bootTidepool({
    agentAdmin: { delete: async () => {} },
    profileAdmin: { delete: async () => {} },
    workspaceAdmin: { delete: async () => "/work/lagoon" },
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const { tools } = await client.listTools();
    // 扉は WebUI のみ —— 配線されていても MCP には現れない
    expect(tools.map((tool) => tool.name).filter((name) => name.startsWith("delete_"))).toEqual([]);
  } finally {
    await client.close();
  }
});

it("create_workspace は mode と各引数を listTools で advertise する(issue #685)", async () => {
  t = await bootTidepool({ workspaceAdmin: { create: async () => "/mnt/workspaces/harbor" } });
  const client = await managementMcpClient(t.baseUrl);
  try {
    const { tools } = await client.listTools();
    const schema: any = tools.find((tool) => tool.name === "create_workspace")?.inputSchema;
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(["mode", "name", "notes", "protected", "path", "repo"]));
    expect(schema.properties.mode.enum).toEqual(["register", "clone", "create"]);
    expect(schema.required).toEqual(expect.arrayContaining(["name", "mode"]));
  } finally {
    await client.close();
  }
});

it("create_workspace は mode と path / repo の組み合わせが欠けた呼び出しを拒み、workspace を作らない(issue #685)", async () => {
  const created = vi.fn(async () => "/mnt/workspaces/harbor");
  t = await bootTidepool({ workspaceAdmin: { create: created } });
  const client = await managementMcpClient(t.baseUrl);
  try {
    for (const args of [
      { name: "harbor", mode: "register" },
      { name: "harbor", mode: "clone" },
      { name: "harbor", mode: "adopt", path: "/work/harbor" },
    ]) {
      const result: any = await client.callTool({ name: "create_workspace", arguments: args });
      expect(result.isError).toBe(true);
    }
    expect(created).not.toHaveBeenCalled();
  } finally {
    await client.close();
  }
});

it("create_workspace は生きた dev checkout の信号でも登録を通し、信号と clone 入口の提案を結果に載せる(issue #383)", async () => {
  const calls: CreateWorkspaceInput[] = [];
  t = await bootTidepool({
    workspaceAdmin: {
      create: async (input) => {
        calls.push(input);
        if (input.mode === "register" && input.confirm !== true) {
          throw new LiveCheckoutSignalsError(
            input.path,
            ["uncommitted_changes", "claude_settings_hooks", "claude_subagents"],
            "/mnt/workspaces/tidepool",
          );
        }
        return "/home/masaki/tidepool";
      },
    },
  });
  const client = await managementMcpClient(t.baseUrl);
  try {
    // 確認をエージェントに肩代わりさせる経路は作らない: スキーマに `confirm` が
    // 無いので、1回目はエージェントの確認なしでドメインに届く(下の calls[0] が undefined)
    const create: any = await client.callTool({
      name: "create_workspace",
      arguments: { name: "tidepool", mode: "register", path: "/home/masaki/tidepool" },
    });

    // 拒否ではない —— 登録は通る(issue #383 の「やらないこと」: 自動拒否)
    expect(create.isError ?? false).toBe(false);
    const payload: any = readToolPayload(create);
    expect(payload.path).toBe("/home/masaki/tidepool");
    expect(payload.notice).toContain("uncommitted_changes, claude_settings_hooks, claude_subagents");
    expect(payload.notice).toContain("/mnt/workspaces/tidepool");
    // 文面はこの扉が綴る: HTTP の扉宛ての「confirm: true で出し直せ」を写すと、
    // 既に済んだ操作の指示になり、かつスキーマに無い引数を名指しすることになる
    expect(payload.notice).not.toContain("confirm");
    // adapter が内部で立てた2回目だけが confirm を持つ
    expect(calls.map((c) => (c as any).confirm)).toEqual([undefined, true]);
  } finally {
    await client.close();
  }
});

it("管理MCP の人間の書き込み5つの口は、原文を送って言語の申告を省くと拒む —— Exemplar の注釈は注釈ごと(ADR 0230 決定1)", async () => {
  t = await bootTidepool();
  // setup のみ: 事例の decision と、修正値で答える memory の提案 question
  const task = registerTask(t.db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
  const decision = logDecision(t.db, task, "split the migration into two commits", "deckhand", t.clock.now(), "worker");
  const candidate_id = createBehaviorCandidate(t.db, fixtureMemoryWrites(t.declarations), { scope: null, path: "habits", title: "Split", text: "Split it.", addressee: null, source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" } }, "board", t.clock.now()).entry_id;
  const { question_id } = proposeMemoryChange(t.db, t.declarations, task.id, { op: "approve", candidate_id, rationale: "r" }, "auditor", t.clock.now());
  const original = { original_title: "分ける", original_text: "移行を分ける" };
  const annotation = { anchor: "whole", polarity: "imitate", text: "Split it.", original: "分ける" };
  const calls: Array<[string, Record<string, unknown>]> = [
    ["record_knowledge", { workspace: null, path: "build", title: "Split", text: "Split it.", ...original }],
    ["define_memory_branch", { workspace: null, path: "build", text: "Split it.", original_text: "分ける" }],
    ["record_behavior", { workspace: null, path: "habits", title: "Split", text: "Split it.", addressee: null, ...original }],
    ["record_exemplar", { workspace: null, path: "habits", title: "Split", addressee: null, source_event_id: decision, annotations: [{ ...annotation, original_language: "Japanese" }, annotation] }],
    ["answer_question", { task_id: question_id, answers: ["approve"], amendment: original }],
    ["answer_question", { task_id: question_id, answers: ["approve"], amendment: { annotations: [annotation] } }],
  ];
  const client = await managementMcpClient(t.baseUrl);
  try {
    for (const [name, args] of calls) {
      const result: any = await client.callTool({ name, arguments: args });
      expect([name, result.isError, result.content[0].text]).toEqual([name, true, expect.stringContaining("original_language")]);
    }
    expect((await api(t.baseUrl, "GET", "/api/settings/memory/entries")).json.entries.filter((e: any) => e.author.activity === "human")).toEqual([]);
    // 空白だけの原文は原文が無いのと同じで、申告を求めない
    const blank: any = await client.callTool({ name: "record_knowledge", arguments: { workspace: null, path: "build", title: "Split", text: "Split it.", original_title: " ", original_text: "\n" } });
    expect(blank.isError).toBeFalsy();
  } finally {
    await client.close();
  }
});
