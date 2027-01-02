import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { updateAgent } from "../src/agent-create.js";
import { openDb } from "../src/db.js";
import { InvalidAgentDefinitionError, loadRegistry, UnknownAgentError, UnknownAuthorityProfileError } from "../src/registry.js";
import { RegistryPushFailedError } from "../src/registry-write.js";
import { FakeClock } from "./fakes.js";
import { makeRegistry, makeRemoteBackedRegistry, rejectRegistryPushes, TEST_BOARD_HOME } from "./registry-fixture.js";

// 管理の扉は読めない registry の止まりを盤面の db に立てる(ADR 0403 決定5)—— ここの registry はどれも読めるので、何も書かれない
const db = openDb(":memory:");
const clock = new FakeClock();

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();
}

/** fixture を main に正規化(create-agent.test.ts と同じ理由: ADR 0020)。 */
async function makeMainRegistry(files: Record<string, string> = {}): Promise<string> {
  const dir = await makeRegistry(files);
  git(dir, "branch", "-M", "main");
  return dir;
}

describe("updateAgent: version 自動インクリメント(issue #70 — 機械刻印、呼び出し側は渡せない)", () => {
  it("編集で最後の数値セグメントが +1 され(0.3.1 → 0.3.2)、渡したフィールドで全書き換えされる", async () => {
    const registryDir = await makeMainRegistry();

    await updateAgent(
      {
        name: "deckhand",
        authority: "standard",
        provider: "anthropic",
        description: "Rewritten description",
        icon: "🦀",
        skills: ["@workspace"],
        systemPrompt: "You are Deckhand, rewritten.",
      },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    const agent = loadRegistry(registryDir, "purely-local").agents.deckhand;
    expect(agent).toEqual({
      name: "deckhand",
      version: "0.3.2",
      authority: "standard",
      provider: ["anthropic"],
      description: "Rewritten description",
      icon: "🦀",
      unknownFields: [],
      skills: ["@workspace"],
      systemPrompt: "You are Deckhand, rewritten.",
    });
    // registryDir 自身の working tree は checkout ではなく着地先の ref だけを見る
    // (ADR 0052 決定6)
    expect(git(registryDir, "log", "-1", "--format=%s")).toBe("update agent deckhand via WebUI");
    expect(git(registryDir, "log", "-1", "--format=%an")).toBe("tidepool");
  });

  it("非 semver の単一数値でも刻める(3 → 4)", async () => {
    const registryDir = await makeMainRegistry({
      "agents/crab.md": "---\nversion: 3\nauthority: standard\nprovider: anthropic\nskills:\n  - '*'\ndescription: d\n---\np\n",
    });

    await updateAgent(
      { name: "crab", authority: "standard", provider: "anthropic", description: "d2", skills: ["*"], systemPrompt: "p" },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(loadRegistry(registryDir, "purely-local").agents.crab!.version).toBe("4");
  });

  it("数値セグメントが一つもない version は 1 に振り直す — 刻印は常に前へ進む", async () => {
    const registryDir = await makeMainRegistry({
      "agents/crab.md": "---\nversion: beta\nauthority: standard\nprovider: anthropic\nskills:\n  - '*'\ndescription: d\n---\np\n",
    });

    await updateAgent(
      { name: "crab", authority: "standard", provider: "anthropic", description: "d2", skills: ["*"], systemPrompt: "p" },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(loadRegistry(registryDir, "purely-local").agents.crab!.version).toBe("1");
  });
});

describe("updateAgent: checkout の位置に依存しない書き込み(ADR 0052 決定6 / issue #210)", () => {
  it("registry クローンが registry-edit タスクのブランチに居ても、編集がリモート main へ着地する", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "checkout", "-b", "task/registry-edit-1");

    await updateAgent(
      {
        name: "deckhand",
        authority: "standard",
        provider: "anthropic",
        description: "Rewritten description",
        skills: ["@workspace"],
        systemPrompt: "You are Deckhand, rewritten.",
      },
      { db, clock, registry: { dir: registryDir, mode: "remote-backed", homeId: TEST_BOARD_HOME } },
    );

    expect(loadRegistry(registryDir, "remote-backed").agents.deckhand?.description).toBe(
      "Rewritten description",
    );
    expect(git(registryDir, "log", "-1", "--format=%s", "refs/remotes/origin/main")).toBe(
      "update agent deckhand via WebUI",
    );
    expect(git(registryDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("task/registry-edit-1");
  });

  it("push が失敗すると致命 — リモートに編集が残らない(ADR 0052 決定1)", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    rejectRegistryPushes(registryDir);

    await expect(
      updateAgent(
        {
          name: "deckhand",
          authority: "standard",
          provider: "anthropic",
          description: "Rewritten description",
          skills: ["@workspace"],
          systemPrompt: "You are Deckhand, rewritten.",
        },
        { db, clock, registry: { dir: registryDir, mode: "remote-backed", homeId: TEST_BOARD_HOME } },
      ),
    ).rejects.toThrow(RegistryPushFailedError);

    expect(loadRegistry(registryDir, "remote-backed").agents.deckhand?.description).not.toBe(
      "Rewritten description",
    );
  });
});

describe("updateAgent: no-change 編集(issue #70 — workspace-create の porcelain チェックの agent 版)", () => {
  it("provider を配列から1つに減らすと単一文字列で書き戻し、実効構成の変更として version を進める(issue #175)", async () => {
    const registryDir = await makeMainRegistry({
      "agents/crab.md": "---\nversion: 3\nauthority: standard\nprovider: [anthropic, openai]\nskills:\n  - '*'\ndescription: d\n---\np\n",
    });

    await updateAgent(
      {
        name: "crab",
        authority: "standard",
        provider: "anthropic",
        description: "d",
        skills: ["*"],
        systemPrompt: "p",
      },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(loadRegistry(registryDir, "purely-local").agents.crab).toMatchObject({
      version: "4",
      provider: ["anthropic"],
    });
    // registryDir 自身の working tree ではなく着地先の ref から読む(ADR 0052 決定6)
    expect(git(registryDir, "show", "main:agents/crab.md")).toContain("provider: anthropic\n");
  });

  // issue #2694: 保存側に壊れた行が残る定義の同じ再送は no-change ではなく書き直し —— 何も変えずに
  // 提出し直した編集が修復経路になる(「何か1欄変える」に依らない)。
  it.each([
    ["schema に無いキー", "mcp_servers:\n  - github\n", "mcp_servers"],
    // ADR 0410 の配備: agent.md に残った段の行は、フォームで保存し直せば落ちる
    ["agent の段の行", "tier: frontier\n", "tier:"],
  ])("%s が残る定義は実効フィールドが同じ再送でも書き直して commit し、version を進める", async (_kind, line, key) => {
    const registryDir = await makeMainRegistry({
      "agents/crab.md": `---\nversion: 3\nauthority: standard\nprovider: anthropic\nskills:\n  - '*'\ndescription: d\n${line}---\np\n`,
    });
    const before = git(registryDir, "rev-parse", "main");

    await updateAgent(
      { name: "crab", authority: "standard", provider: "anthropic", description: "d", skills: ["*"], systemPrompt: "p" },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(git(registryDir, "rev-parse", "main")).not.toBe(before);
    expect(git(registryDir, "show", "main:agents/crab.md")).not.toContain(key);
    expect(loadRegistry(registryDir, "purely-local").agents.crab).toMatchObject({ version: "4", unknownFields: [] });
  });

  // ADR 0450 決定4: 扉は github_operations を運ばない —— 編集は保存側の要求を持ち越し、知らない操作の名前は schema に無いキーと同じく書き直しで落とす
  it("知らない GitHub の操作が残る定義は同じ再送でも書き直して commit し、知っている操作だけを残す", async () => {
    const registryDir = await makeMainRegistry({
      "agents/crab.md": "---\nversion: 3\nauthority: standard\nprovider: anthropic\nskills:\n  - '*'\ndescription: d\ngithub_operations:\n  - issue_list\n  - issue_delete\n---\np\n",
    });
    const before = git(registryDir, "rev-parse", "main");

    await updateAgent(
      { name: "crab", authority: "standard", provider: "anthropic", description: "d", skills: ["*"], systemPrompt: "p" },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(git(registryDir, "rev-parse", "main")).not.toBe(before);
    expect(loadRegistry(registryDir, "purely-local").agents.crab).toMatchObject({ version: "4", githubOperations: ["issue_list"] });
  });

  it("description の編集は github_operations を持ち越す", async () => {
    const registryDir = await makeMainRegistry({
      "agents/crab.md": "---\nversion: 3\nauthority: standard\nprovider: anthropic\nskills:\n  - '*'\ndescription: d\ngithub_operations:\n  - issue_list\n  - issue_view\n---\np\n",
    });

    await updateAgent(
      { name: "crab", authority: "standard", provider: "anthropic", description: "d2", skills: ["*"], systemPrompt: "p" },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(loadRegistry(registryDir, "purely-local").agents.crab).toMatchObject({ description: "d2", githubOperations: ["issue_list", "issue_view"] });
  });

  // ADR 0556 決定6 / ADR 0559 決定1: 扉はこの2つの許可を運ばない —— 編集で許可が消えると、その道具が黙って面から落ちる
  it.each([
    ["board_sandbox", "boardSandbox"],
    ["web_tools", "webTools"],
  ] as const)("description の編集は %s を持ち越し、同じ再送は commit しない", async (field, key) => {
    const registryDir = await makeMainRegistry({
      "agents/crab.md": `---\nversion: 3\nauthority: standard\nprovider: anthropic\nskills:\n  - '*'\ndescription: d\n${field}: true\n---\np\n`,
    });
    const edit = () =>
      updateAgent(
        { name: "crab", authority: "standard", provider: "anthropic", description: "d2", skills: ["*"], systemPrompt: "p" },
        { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
      );

    await edit();
    expect(loadRegistry(registryDir, "purely-local").agents.crab).toMatchObject({ version: "4", description: "d2", [key]: true });
    await edit();
    expect(loadRegistry(registryDir, "purely-local").agents.crab).toMatchObject({ version: "4", [key]: true });
  });

  // 人間の扉が mcp: を編集するのは #2714 —— それまで編集は保存側の付与を持ち越し、成立しない付与は書き直しで落とす
  it("description の編集は mcp の付与を持ち越し、定義の無いサーバと * の付与だけを落とす", async () => {
    const registryDir = await makeMainRegistry({
      "proxied-servers/blender.yaml": "operator: self\ntools: {}\n",
      "proxied-servers/docs.yaml": "operator: self\ntools: {}\n",
      "agents/crab.md": "---\nversion: 3\nauthority: standard\nprovider: anthropic\nskills:\n  - '*'\ndescription: d\nmcp:\n  blender:\n    - render\n  gone:\n    - lookup\n  docs: '*'\n---\np\n",
    });

    await updateAgent(
      { name: "crab", authority: "standard", provider: "anthropic", description: "d2", skills: ["*"], systemPrompt: "p" },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    const { description, mcp } = loadRegistry(registryDir, "purely-local").agents.crab!;
    expect({ description, mcp }).toEqual({ description: "d2", mcp: { blender: ["render"] } });
    expect(git(registryDir, "show", "main:agents/crab.md")).not.toContain("gone");
  });

  it("実効フィールドが不変な再送はコミットなしの成功で、version も上がらない", async () => {
    const registryDir = await makeMainRegistry();
    // fixture の deckhand と同一内容(version は入力に存在しない)
    const same = {
      name: "deckhand",
      authority: "standard",
      provider: "anthropic",
      description: "General work agent for the tidepool board",
      skills: ["*"],
      systemPrompt:
        "You are Deckhand, the tidepool board's general work agent.\nWork only through the tidepool MCP verbs.",
    };
    const before = git(registryDir, "rev-parse", "HEAD");

    await updateAgent(same, { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } });

    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(loadRegistry(registryDir, "purely-local").agents.deckhand!.version).toBe("0.3.1");
  });

  it("末尾改行付き systemPrompt の再送も no-change — parseAgentFile が trim して読む以上、外側の空白は保存されない正規形で比較する", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");

    await updateAgent(
      {
        name: "deckhand",
        authority: "standard",
        provider: "anthropic",
        description: "General work agent for the tidepool board",
        skills: ["*"],
        systemPrompt:
          "You are Deckhand, the tidepool board's general work agent.\nWork only through the tidepool MCP verbs.\n",
      },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(loadRegistry(registryDir, "purely-local").agents.deckhand!.version).toBe("0.3.1");
  });
});

describe("updateAgent: provider 検証(ADR 0097 — 編集でも登録時と同じ2種の検査)", () => {
  it("provider の付け替え(anthropic → moonshot)は実効フィールドの変更として version を進め、frontmatter に書かれる", async () => {
    const registryDir = await makeMainRegistry();

    await updateAgent(
      {
        name: "deckhand",
        authority: "standard",
        provider: "moonshot",
        description: "General work agent for the tidepool board",
        skills: ["*"],
        systemPrompt:
          "You are Deckhand, the tidepool board's general work agent.\nWork only through the tidepool MCP verbs.",
      },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(loadRegistry(registryDir, "purely-local").agents.deckhand).toMatchObject({
      version: "0.3.2",
      provider: ["moonshot"],
    });
    expect(git(registryDir, "show", "main:agents/deckhand.md")).toContain("provider: moonshot");
  });

  it("列挙にない provider への付け替えは InvalidAgentDefinitionError で拒否され、コミットを積まない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(
      updateAgent(
        { name: "deckhand", authority: "standard", provider: "moonshto", description: "d", skills: ["*"], systemPrompt: "p" },
        { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
      ),
    ).rejects.toThrow(InvalidAgentDefinitionError);
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });
});

describe("updateAgent: authority 検証(issue #70 — 編集でも既存プロファイルのみ)", () => {
  it("registry にないプロファイル名への付け替えは拒否され、コミットを積まない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(
      updateAgent(
        { name: "deckhand", authority: "no-such-profile", provider: "anthropic", description: "d", skills: ["*"], systemPrompt: "p" },
        { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
      ),
    ).rejects.toThrow(UnknownAuthorityProfileError);
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });
});

describe("updateAgent: 存在しないエージェント(issue #70 — 編集は既存名のみ)", () => {
  it("registry にない名前は UnknownAgentError で拒否され、ファイルもコミットも増えない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(
      updateAgent(
        { name: "ghost", authority: "standard", provider: "anthropic", description: "d", skills: ["*"], systemPrompt: "p" },
        { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
      ),
    ).rejects.toThrow(UnknownAgentError);
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(loadRegistry(registryDir, "purely-local").agents.ghost).toBeUndefined();
  });
});
