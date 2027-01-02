import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { resolveExecutionAgent } from "../src/agent.js";
import {
  assertValidAgentDefinition,
  assertValidAgentName,
  assertValidAuthorityProfileName,
  assertValidSkillAllowlist,
  assertValidWorkspaceName,
  InvalidAgentDefinitionError,
  InvalidAgentNameError,
  InvalidAuthorityProfileNameError,
  InvalidSkillAllowlistError,
  InvalidWorkspaceNameError,
  isBuiltInAgentName,
  loadRegistry,
  type Registry,
  refreshRegistry,
} from "../src/registry.js";
import { FIXTURE_WORKSPACE, makeRegistry, makeRemoteBackedRegistry } from "./registry-fixture.js";

function makeMinimalRegistry(workspaceNames: string[]): Registry {
  return {
    commit: "0".repeat(40),
    agents: {},
    authority: {},
    proxiedServers: {},
    workspaces: Object.fromEntries(workspaceNames.map((name) => [name, { path: `/tmp/${name}` }])),
  };
}

describe("assertValidWorkspaceName", () => {
  it("registry に既存の名前と衝突する名前は拒否する", () => {
    const registry = makeMinimalRegistry(["sandbox"]);
    expect(() => assertValidWorkspaceName(registry, "sandbox")).toThrow(InvalidWorkspaceNameError);
  });

  it("Object.prototype 由来の名前(toString など)は実際に登録されていなければ通す", () => {
    const registry = makeMinimalRegistry([]);
    expect(() => assertValidWorkspaceName(registry, "toString")).not.toThrow();
    expect(() => assertValidWorkspaceName(registry, "constructor")).not.toThrow();
  });
});

it.each([
  ["workspace", assertValidWorkspaceName, InvalidWorkspaceNameError, "workspaceName"],
  ["agent", assertValidAgentName, InvalidAgentNameError, "agentName"],
  ["authority profile", assertValidAuthorityProfileName, InvalidAuthorityProfileNameError, "profileName"],
] as const)("%s guard maps the leaf refusal to its typed name error", (kind, assertName, ErrorClass, nameProperty) => {
  let error: unknown;
  try { assertName(makeMinimalRegistry([]), "."); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(ErrorClass);
  expect(error).toMatchObject({
    [nameProperty]: ".",
    message: `invalid ${kind} name ".": must contain only letters, digits, '-', '_', '.' and not be '.' or '..'`,
  });
});

it("skill guard retains the offending entry in its typed refusal", () => {
  let error: unknown;
  try { assertValidSkillAllowlist(["@workspace", "foo*"]); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(InvalidSkillAllowlistError);
  expect(error).toMatchObject({
    entry: "foo*",
    message: 'invalid skill allowlist entry "foo*": a "*" may appear only as "*" alone or a "<name>:*" glob',
  });
});

describe("盤面の予約 worker id(human / tidepool)の名前の門", () => {
  it("agent 名としては拒否し、盤面が予約した worker id だと理由に書く", () => {
    const registry = makeMinimalRegistry([]);
    for (const name of ["human", "tidepool"]) {
      expect(() => assertValidAgentName(registry, name)).toThrow(InvalidAgentNameError);
      expect(() => assertValidAgentName(registry, name)).toThrow(/reserved by the board/);
    }
  });

  it("workspace 名と authority profile 名としては通す(予約は agent の worker id 衝突のためだけ)", () => {
    const registry = makeMinimalRegistry([]);
    for (const name of ["human", "tidepool"]) {
      expect(() => assertValidWorkspaceName(registry, name)).not.toThrow();
      expect(() => assertValidAuthorityProfileName(registry, name)).not.toThrow();
    }
  });
});

describe("loadRegistry", () => {
  it("remote-backed はローカル main ではなく更新済み origin/main を読む(ADR 0052)", async () => {
    const { registryDir, publish } = await makeRemoteBackedRegistry();
    publish(
      "agents/deckhand.md",
      `---\ndescription: Merged registry definition\nversion: 0.4.0\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\n---\nYou are the merged Deckhand.\n`,
      "merged registry change",
    );
    await refreshRegistry(registryDir, undefined);

    expect({
      remote: loadRegistry(registryDir, "remote-backed").agents.deckhand!.version,
      // 同じ clone をローカル main として読めば fixture のままである —— 差が出て
      // いなければ、上の 0.4.0 は ref の選択ではなく別の理由で通ったことになる
      local: loadRegistry(registryDir, "purely-local").agents.deckhand!.version,
    }).toEqual({ remote: "0.4.0", local: "0.3.1" });
  });

  it("agent 定義を読み込む: frontmatter の version と authority 参照、本文がシステムプロンプト", async () => {
    const dir = await makeRegistry();
    const registry = loadRegistry(dir, "purely-local");
    const agent = registry.agents.deckhand!;
    expect(agent.version).toBe("0.3.1");
    expect(agent.authority).toBe("standard");
    expect(agent.systemPrompt).toContain("You are Deckhand");
    // frontmatter is metadata, not prompt text
    expect(agent.systemPrompt).not.toContain("version:");
  });

  // issue #1367: registry は作成の門を通らずにも変わる(手書きの commit・registry-edit PR の
  // merge —— ADR 0061)。読み込みでも作成の門と同じ名前の規則を当て、違反は読み込み全体を倒す
  const VALID_AGENT_MD = `---\nversion: 0.1.0\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\ndescription: An agent\n---\nBody.\n`;
  const VALID_AUTHORITY_YAML = "guidance: x\nassignable_to: []\nmerge: external\noutward_ceiling: read\n";

  it("盤面の予約 worker id(human / tidepool)と同名の agent ファイルを含む commit は読み込みを倒す", async () => {
    for (const name of ["human", "tidepool"]) {
      const dir = await makeRegistry({ [`agents/${name}.md`]: VALID_AGENT_MD });
      expect(() => loadRegistry(dir, "purely-local")).toThrow(InvalidAgentNameError);
      expect(() => loadRegistry(dir, "purely-local")).toThrow(/reserved by the board/);
    }
  });

  it("名前が . になる agents/..md を含む commit は読み込みを倒す", async () => {
    const dir = await makeRegistry({ "agents/..md": VALID_AGENT_MD });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(InvalidAgentNameError);
    expect(() => loadRegistry(dir, "purely-local")).toThrow('invalid agent name "."');
  });

  // issue #1372: basename("agents/.md", ".md") は ".md" を返し、名前 .md の agent が
  // agents/.md.md を指してファイルとずれる。これが起きないのは readRegistryFiles の
  // 正規表現(`[^/]+`)が拡張子だけのファイルを読み込み前に落とすから —— その性質の釘
  it("拡張子だけの agents/.md・authority/.yaml は読み込まず、名前 .md・.yaml の登録を作らない", async () => {
    const dir = await makeRegistry({
      "agents/.md": VALID_AGENT_MD,
      "authority/.yaml": VALID_AUTHORITY_YAML,
    });
    const registry = loadRegistry(dir, "purely-local");
    expect(Object.keys(registry.agents)).not.toContain(".md");
    expect(Object.keys(registry.authority)).not.toContain(".yaml");
  });

  it("invalid authority filename maps to an authority-profile name error on load", async () => {
    const dir = await makeRegistry({ "authority/..yaml": VALID_AUTHORITY_YAML });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(InvalidAuthorityProfileNameError);
    expect(() => loadRegistry(dir, "purely-local")).toThrow('invalid authority profile name "."');
  });

  it("invalid workspace key maps to a workspace name error on load", async () => {
    const dir = await makeRegistry({ "workspaces.yaml": '".":\n  path: /tmp/ws\n' });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(InvalidWorkspaceNameError);
    expect(() => loadRegistry(dir, "purely-local")).toThrow('invalid workspace name "."');
  });

  it("予約 worker id の拒否は agent だけ: human という名の authority profile と workspace は読み込める", async () => {
    const dir = await makeRegistry({
      "authority/human.yaml": VALID_AUTHORITY_YAML,
      "workspaces.yaml": "human:\n  path: /tmp/human\n",
    });
    const registry = loadRegistry(dir, "purely-local");
    expect(registry.authority.human).toBeDefined();
    expect(registry.workspaces.human).toBeDefined();
  });

  it("本文が空の agent 定義(frontmatter のみ)を許容し、systemPrompt が空文字になる(ADR 0017: 既定エージェントの正規形は本文が空 — issue #51)", async () => {
    // the canonical default agent (tako) carries no specialty prose; the
    // worker protocol is injected code-side. The closing `---` needs a
    // trailing newline for parseAgentFile's frontmatter regex to match — an
    // empty body is `---\n` with nothing after it.
    const dir = await makeRegistry({
      "agents/tako.md": `---\ndescription: General work agent for the tidepool board\nversion: 0.1.0\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\nicon: \u{1F419}\n---\n`,
    });
    const registry = loadRegistry(dir, "purely-local");
    expect(registry.agents.tako!.systemPrompt).toBe("");
    expect(registry.agents.tako!.icon).toBe("\u{1F419}");
  });

  // ADR 0450 決定4: GitHub の操作の要求は agent 定義のキー(ADR 0495 決定2)。改名前のキー github_verbs も知らない操作の名前も読み込みを倒さず、門が名指して拒む(issue #2694 / ADR 0097 決定3)
  it("github_operations は読み込まれて門を通り、改名前の github_verbs と知らない操作の名前(verb の名前を含む)は門が名指して拒む", async () => {
    const agent = (name: string, line: string) => `---\nversion: 1\nauthority: standard\nprovider: anthropic\nskills: []\ndescription: d\n${line}\n---\n${name}\n`;
    const dir = await makeRegistry({
      "agents/reader.md": agent("reader", "github_operations:\n  - issue_list\n  - issue_view\n  - issue_create\n  - issue_comment\n  - dependency_add"),
      "agents/renamed.md": agent("renamed", "github_verbs:\n  - issue_list"),
      "agents/unknown.md": agent("unknown", "github_operations:\n  - issue_list\n  - issue_delete"),
      "agents/verb.md": agent("verb", "github_operations:\n  - gh_issue_list"),
    });
    const registry = loadRegistry(dir, "purely-local");
    expect(registry.agents.reader!.githubOperations).toEqual(["issue_list", "issue_view", "issue_create", "issue_comment", "dependency_add"]);
    expect(() => assertValidAgentDefinition("reader", registry.agents.reader!)).not.toThrow();
    expect(() => assertValidAgentDefinition("renamed", registry.agents.renamed!)).toThrow("agent renamed: agent.md has keys it does not accept: github_verbs.");
    expect(() => assertValidAgentDefinition("unknown", registry.agents.unknown!)).toThrow(
      'agent unknown: unknown GitHub operation "issue_delete" in github_operations (expected any of issue_list / issue_view / issue_create / issue_comment / dependency_add / comment_edit:session / comment_edit:task / comment_edit:agent / comment_edit:any / issue_edit:session / issue_edit:task / issue_edit:agent / issue_edit:any / dependency_remove:session / dependency_remove:task / dependency_remove:agent / dependency_remove:any)',
    );
    expect(() => assertValidAgentDefinition("verb", registry.agents.verb!)).toThrow('agent verb: unknown GitHub operation "gh_issue_list" in github_operations');
  });

  // ADR 0556 決定6 / ADR 0559 決定1: 既定は使えない
  it.each([
    ["board_sandbox", "boardSandbox"],
    ["web_tools", "webTools"],
  ] as const)("%s は真のときだけ許可になり、無い・偽の定義も門を通り、真偽でない値は読み込みが拒む", async (field, key) => {
    const agent = (line: string) => `---\nversion: 1\nauthority: standard\nprovider: anthropic\nskills: []\ndescription: d\n${line}---\np\n`;
    const dir = await makeRegistry({ "agents/open.md": agent(`${field}: true\n`), "agents/closed.md": agent(`${field}: false\n`), "agents/silent.md": agent("") });
    const { agents } = loadRegistry(dir, "purely-local");
    expect([agents.open, agents.closed, agents.silent].map((definition) => definition![key])).toEqual([true, undefined, undefined]);
    for (const name of ["open", "closed", "silent"]) expect(() => assertValidAgentDefinition(name, agents[name]!)).not.toThrow();
    const wrong = await makeRegistry({ "agents/wrong.md": agent(`${field}: "yes"\n`) });
    expect(() => loadRegistry(wrong, "purely-local")).toThrow(field);
  });

  // ADR 0327 決定3・4: 定義は registry の資源で、分類の既定は最も強い値(fail-closed)
  it("代理サーバの定義を読み込む: 分類を省いた tool は workspace_or_host_write、shared の既定は false で、4値の分類を書ける", async () => {
    const dir = await makeRegistry({
      "proxied-servers/blender.yaml": "operator: self\ntools:\n  get_scene: read\n  add_note: external_append\n  edit_note: external_write\n  save_file: workspace_or_host_write\n  render:\n",
      "proxied-servers/context7.yaml": "operator: third_party\nshared: true\ntools: {}\n",
    });
    expect(loadRegistry(dir, "purely-local").proxiedServers).toEqual({
      blender: {
        operator: "self",
        shared: false,
        tools: { get_scene: "read", add_note: "external_append", edit_note: "external_write", save_file: "workspace_or_host_write", render: "workspace_or_host_write" },
      },
      context7: { operator: "third_party", shared: true, tools: {} },
    });
  });

  it.each([
    ["予約名 tidepool", "tidepool", "operator: self\ntools: {}\n", "reserved"],
    ["URL と設定の鍵に使えない名前", "my.server", "operator: self\ntools: {}\n", "may hold only letters"],
    ["tool 名の *", "blender", 'operator: self\ntools:\n  "*": read\n', "may hold only letters"],
    ["知らない分類", "blender", "operator: self\ntools:\n  render: write\n", "render"],
    ["知らない欄", "blender", "operator: self\ntools: {}\nurl: http://127.0.0.1\n", "url"],
  ])("代理サーバの定義の%sは registry の読み込みで拒む", async (_, name, body, reason) => {
    const dir = await makeRegistry({ [`proxied-servers/${name}.yaml`]: body });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(reason);
  });

  // ADR 0327 決定3: サーバの定義を1つ消しただけで registry 全体が読めなくならないよう、読み込みは名前の文法だけを見る
  it("workspace が受容する第三者のサーバの名前は、定義が無くても読み込み、文法に合わなければ拒む", async () => {
    const accepting = (name: string) => makeRegistry({ "workspaces.yaml": JSON.stringify({ tidepool: { accepted_third_party_servers: [name] } }) });
    expect(loadRegistry(await accepting("context7"), "purely-local").workspaces.tidepool?.accepted_third_party_servers).toEqual(["context7"]);
    for (const name of ["*", "", "my.server"]) {
      const dir = await accepting(name);
      expect(() => loadRegistry(dir, "purely-local")).toThrow(`invalid accepted_third_party_servers entry "${name}": a server name may hold only letters`);
    }
  });

  // ADR 0327 決定3・7: 静的な不成立は pickup の門が agent 1体の隔離にする
  it.each([
    ["定義のあるサーバと tool 名", "  blender:\n    - render", undefined],
    ["tool 名の *", '  blender:\n    - "*"', 'mcp lists tool "*" of server "blender"'],
    ["サーバ名の *", '  "*":\n    - render', 'server "*"'],
    ["予約名 tidepool", "  tidepool:\n    - complete_task", 'the reserved server name "tidepool"'],
    ["定義の無いサーバ名", "  blendr:\n    - render", 'server "blendr", which has no definition'],
    ["列でなく値で書いた tool 名の *", '  blender: "*"', 'mcp lists tool "*" of server "blender"'],
    ["値だけの *", '  "*"', 'server "*"'],
    ["サーバ名の列に書いた *", '  - "*"', 'server "*"'],
    ["tool を言わないサーバ名", "  blender", 'mcp lists tool "*" of server "blender"'],
  ])("mcp: の%sを、読み込みは倒さず門が見る", async (_, grant, refusal) => {
    const dir = await makeRegistry({
      "proxied-servers/blender.yaml": "operator: self\ntools:\n  render: read\n",
      "agents/artist.md": `---\nversion: 1\nauthority: standard\nprovider: anthropic\nskills: []\ndescription: d\nmcp:\n${grant}\n---\np\n`,
    });
    const registry = loadRegistry(dir, "purely-local");
    const resolve = () => resolveExecutionAgent(registry, "deckhand", "artist", "work");
    if (refusal === undefined) expect(resolve().definition.mcp).toEqual({ blender: ["render"] });
    else {
      expect(resolve).toThrow(InvalidAgentDefinitionError);
      expect(resolve).toThrow(refusal);
      expect(resolveExecutionAgent(registry, "deckhand", null, "work").definition.name).toBe("deckhand");
    }
  });

  it("frontmatter の description は必須: 欠落は登録時にエラーになる(roster の1行を担う散文 — issue #43 / ADR 0014)", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\n---\nYou are Deckhand.\n`,
    });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/description/i);
  });

  it("agent 定義の description を読み込む: roster の1行に載る散文(issue #43)", async () => {
    const dir = await makeRegistry();
    const registry = loadRegistry(dir, "purely-local");
    expect(registry.agents.deckhand!.description).toBe(
      "General work agent for the tidepool board",
    );
  });

  // issue #2694: 読み込みは schema に無いキーの名前を拾うだけで倒れず、
  // 拒否は門(ADR 0097 決定3)。綴り違いは値でなくキーの問題なので、値の空の1行も数える。
  it("schema に無いキーは読み込みを倒さず unknownFields に残り、provider の綴り違いは省略として展開されたまま", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nproviders: claude\nskills:\n  - "*"\ndescription: d\nmcp_servers:\nmodel: opus\n---\nYou are Deckhand.\n`,
    });
    const registry = loadRegistry(dir, "purely-local");
    const agent = registry.agents.deckhand!;
    expect(agent.unknownFields).toEqual(["providers", "mcp_servers", "model"]);
    expect(agent.provider).toEqual(["anthropic", "openai", "moonshot"]);
    expect(loadRegistry(await makeRegistry(), "purely-local").agents.deckhand!.unknownFields).toEqual([]);
  });

  it("schema に無いキーを持つ定義は門が全部名指しし、受け付けるキーの一覧を添えて拒否する", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nproviders: claude\nskills:\n  - "*"\ndescription: d\nmcp_servers:\n---\nYou are Deckhand.\n`,
    });
    const registry = loadRegistry(dir, "purely-local");
    const check = (name: string) => () => assertValidAgentDefinition(name, registry.agents[name]!);
    expect(check("deckhand")).toThrow(InvalidAgentDefinitionError);
    expect(check("deckhand")).toThrow(
      "agent deckhand: agent.md has keys it does not accept: providers / mcp_servers. Accepted keys: " +
        "version / authority / description / provider / icon / skills / inject_skills / unlock_skills / instruction_maintainer / github_operations / mcp",
    );
  });

  it("frontmatter の provider を読み込む(ADR 0097 決定1: 推論の向き先・課金元の宣言 — harness とは独立した概念)", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nskills:\n  - "*"\ndescription: General work agent for the tidepool board\nprovider: anthropic\n---\nYou are Deckhand.\n`,
    });
    expect(loadRegistry(dir, "purely-local").agents.deckhand!.provider).toEqual(["anthropic"]);
  });

  it("frontmatter の provider は Provider 名の配列でもよい(ADR 0514 決定3)", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nskills:\n  - "*"\ndescription: General work agent for the tidepool board\nprovider: [anthropic, openai]\n---\nYou are Deckhand.\n`,
    });
    expect(loadRegistry(dir, "purely-local").agents.deckhand!.provider).toEqual(["anthropic", "openai"]);
  });

  it("provider の値の列挙の検査は読み込みではなく登録と pickup の門(ADR 0097 決定3): 未知の値も読み込め、違反はその agent 名の quarantine に留まり registry 読み取り全体を倒さない", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nskills:\n  - "*"\ndescription: General work agent for the tidepool board\nprovider: moonshto\n---\nYou are Deckhand.\n`,
    });
    const agent = loadRegistry(dir, "purely-local").agents.deckhand!;
    expect(agent.provider).toEqual(["moonshto"]);
  });

  it("frontmatter の icon は optional: あれば読み、なければ undefined", async () => {
    const withIcon = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\ndescription: General work agent for the tidepool board\nicon: \u{1F419}\n---\nYou are Deckhand.\n`,
    });
    expect(loadRegistry(withIcon, "purely-local").agents.deckhand!.icon).toBe("\u{1F419}");
    const without = await makeRegistry();
    expect(loadRegistry(without, "purely-local").agents.deckhand!.icon).toBeUndefined();
  });

  it("frontmatter の icon が複数文字(絵文字2つ)の場合は登録時にエラーになる(ADR 0026: 単一グラフェム制約)", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\ndescription: General work agent for the tidepool board\nicon: \u{1F419}\u{1F980}\n---\nYou are Deckhand.\n`,
    });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/icon/i);
  });

  it("frontmatter の icon が絵文字以外の文字の場合は登録時にエラーになる", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\ndescription: General work agent for the tidepool board\nicon: a\n---\nYou are Deckhand.\n`,
    });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/icon/i);
  });

  it("frontmatter の icon が Twemoji 収録範囲外の絵文字の場合は登録時にエラーになる(ADR 0026)", async () => {
    // U+1FADD (radish, Unicode 16.0) — not yet in @twemoji/parser's coverage
    // as of the pinned version; tracks the dependency's coverage table by
    // design (ADR 0026: validation must reject what the renderer can't show).
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\ndescription: General work agent for the tidepool board\nicon: \u{1FADD}\n---\nYou are Deckhand.\n`,
    });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/icon/i);
  });

  it("frontmatter の skills 許可リストを読み込む(GLOSSARY.md: エージェント = ベース AI + skills + ...・issue #56 / ADR 0025)", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nprovider: anthropic\ndescription: General work agent for the tidepool board\nskills:\n  - "@workspace"\n  - "@host"\n  - "myplugin:*"\n  - code-review\n  - "myplugin:deploy"\n  - does-not-exist-anywhere\n---\nYou are Deckhand.\n`,
    });
    expect(loadRegistry(dir, "purely-local").agents.deckhand!.skills).toEqual([
      "@workspace", "@host", "myplugin:*", "code-review", "myplugin:deploy", "does-not-exist-anywhere",
    ]);
  });

  it.each([
    ["inject_skills: [ponytail]\n", "Body."],
    ["unlock_skills: [ponytail]\n", "Body."],
    ["", "Use {{skill:ponytail}}."],
  ])("rejects a committed injection, unlock or definition reference outside the skill allowlist (ADR 0448 decision 7)", async (injection, body) => {
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 1\nauthority: standard\ndescription: d\nskills: [tdd]\n${injection}---\n${body}\n`,
    });

    expect(() => loadRegistry(dir, "purely-local")).toThrow(/ponytail.*skills/);
  });

  it("rejects a committed skill named in both the injection and the unlock column (ADR 0448 decision 7)", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": "---\nversion: 1\nauthority: standard\ndescription: d\nskills: [tdd]\ninject_skills: [tdd]\nunlock_skills: [tdd]\n---\nBody.\n",
    });

    expect(() => loadRegistry(dir, "purely-local")).toThrow(/"tdd".*both/);
  });

  it("frontmatter の skills は必須: 欠落は登録時にエラーになる(省略=無制限のフットガンを作らない・issue #41 の線 / ADR 0025)", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nprovider: anthropic\ndescription: General work agent for the tidepool board\n---\nYou are Deckhand.\n`,
    });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/skills/i);
  });

  /** A deckhand definition whose `skills` frontmatter is the given YAML block —
   *  keeps the frontmatter mapping tests to their one varying part. */
  const withSkills = (skillsYaml: string) =>
    makeRegistry({
      "agents/deckhand.md": `---\nversion: 0.3.1\nauthority: standard\nprovider: anthropic\ndescription: General work agent for the tidepool board\nskills:\n${skillsYaml}---\nYou are Deckhand.\n`,
    });

  it("malformed skills frontmatter maps to the typed allowlist refusal", async () => {
    const dir = await withSkills(`  - "foo*"\n`);
    expect(() => loadRegistry(dir, "purely-local")).toThrow(InvalidSkillAllowlistError);
    expect(() => loadRegistry(dir, "purely-local")).toThrow('invalid skill allowlist entry "foo*"');
  });

  it("skills の空リストは全禁止として有効(ADR 0025: 全禁止は空リストで綴る)", async () => {
    const dir = await withSkills(`  []\n`);
    expect(loadRegistry(dir, "purely-local").agents.deckhand!.skills).toEqual([]);
  });

  it("authority プロファイルを読み込む: guidance の prose が取れる", async () => {
    const dir = await makeRegistry();
    const registry = loadRegistry(dir, "purely-local");
    expect(registry.authority.standard!.guidance).toContain("Prefer reversible actions");
  });

  it("assignable_to を省略した authority profile は registry ロード時にエラーになる(issue #41: 省略=無制限のフットガンを潰す)", async () => {
    const dir = await makeRegistry({
      "authority/standard.yaml": `guidance: be careful\nmerge: external\noutward_ceiling: read\n`,
    });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/assignable_to/i);
  });

  it("rejects an authority profile that still declares allowed_workspaces (ADR 0384)", async () => {
    const dir = await makeRegistry({
      "authority/standard.yaml": `guidance: be careful\nassignable_to:\n  - "*"\nallowed_workspaces: []\nmerge: external\noutward_ceiling: read\n`,
    });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/allowed_workspaces/i);
  });

  it("merge を省略した authority profile は registry ロード時にエラーになる(ADR 0079 決定1: ダイヤルは必須の3値)", async () => {
    const dir = await makeRegistry({
      "authority/standard.yaml": `guidance: be careful\nassignable_to:\n  - "*"\n`,
    });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/merge/i);
  });

  it("outward_ceiling を省略した authority profile は registry ロード時にエラーになる(ADR 0450 決定4: 外向きの上限は必須)", async () => {
    const dir = await makeRegistry({
      "authority/standard.yaml": `guidance: be careful\nassignable_to:\n  - "*"\nmerge: external\n`,
    });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/outward_ceiling/);
  });

  // 値の綴りは spec の側(ADR 0495 決定4)から書く —— OUTWARD_CEILING_VALUES を引けば、値が消えても落ちない
  it.each(["read", "external_append", "external_write", "workspace_or_host_write"])("outward_ceiling: %s を宣言した authority profile は読み込める(ADR 0495 決定4)", async (value) => {
    const dir = await makeRegistry({
      "authority/standard.yaml": `guidance: be careful\nassignable_to:\n  - "*"\nmerge: external\noutward_ceiling: ${value}\n`,
    });
    expect(loadRegistry(dir, "purely-local").authority.standard!.outward_ceiling).toBe(value);
  });

  it("outward_ceiling が分類の4値の外の値なら registry ロード時にエラーになる(ADR 0450 決定4、ADR 0495 決定4)", async () => {
    const dir = await makeRegistry({
      "authority/standard.yaml": `guidance: be careful\nassignable_to:\n  - "*"\nmerge: external\noutward_ceiling: write\n`,
    });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/outward_ceiling/);
  });

  it("merge: external を宣言した authority profile は読み込める(ADR 0079: 盤面の外の merge 面の宣言)", async () => {
    const dir = await makeRegistry({
      "authority/standard.yaml": `guidance: be careful\nassignable_to:\n  - "*"\nmerge: external\noutward_ceiling: read\n`,
    });
    expect(loadRegistry(dir, "purely-local").authority.standard!.merge).toBe("external");
  });

  it("エスカレーション権らしきフィールドを持つプロファイルは読み込み自体を拒否する", async () => {
    // the safety valve: upward escalation is never restricted, so the schema
    // is closed — a profile cannot even express such a field by mistake
    const dir = await makeRegistry({
      "authority/standard.yaml": `guidance: be careful\nescalation: forbidden\n`,
    });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/escalation|unrecognized/i);
  });

  it("workspaces.yaml を読み込む: 名前 → パス・repo URL・セットアップメモ", async () => {
    const dir = await makeRegistry({
      "workspaces.yaml": `tidepool:\n  path: ${FIXTURE_WORKSPACE}\n  repo: https://github.com/sinano1107/tidepool.git\n  notes: run npm install before first use\n`,
    });
    const registry = loadRegistry(dir, "purely-local");
    const ws = registry.workspaces.tidepool!;
    expect(ws.path).toBe(FIXTURE_WORKSPACE);
    expect(ws.repo).toBe("https://github.com/sinano1107/tidepool.git");
    expect(ws.notes).toContain("npm install");
  });

  it("workspaces.yaml の protected は optional: あれば読み、省略時は undefined", async () => {
    const withProtected = await makeRegistry({
      "workspaces.yaml": `tidepool:\n  path: /home/pi/work/tidepool\n  protected: true\n`,
    });
    expect(loadRegistry(withProtected, "purely-local").workspaces.tidepool!.protected).toBe(true);
    const without = await makeRegistry();
    expect(loadRegistry(without, "purely-local").workspaces.tidepool!.protected).toBeUndefined();
  });

  it("workspaces.yaml の branch は optional: あれば読み、省略時は undefined(issue #27)", async () => {
    const withBranch = await makeRegistry({
      "workspaces.yaml": `tidepool:\n  path: /home/pi/work/tidepool\n  branch: master\n`,
    });
    expect(loadRegistry(withBranch, "purely-local").workspaces.tidepool!.branch).toBe("master");
    const without = await makeRegistry();
    expect(loadRegistry(without, "purely-local").workspaces.tidepool!.branch).toBeUndefined();
  });

  it("workspaces.yaml の path は optional: 省略しても読み込みエラーにならず undefined になる(ADR 0018)", async () => {
    const dir = await makeRegistry({
      "workspaces.yaml": `sandbox:\n  notes: created by the board\n`,
    });
    const registry = loadRegistry(dir, "purely-local");
    expect(registry.workspaces.sandbox!.path).toBeUndefined();
  });

  it("agents/ と authority/ が無い registry は空として読む: agents は組み込み(Auditor と Interviewer)だけ、authority は空(エラーにしない)", async () => {
    const dir = await makeRegistry({}, { "workspaces.yaml": "tidepool:\n  path: /tmp/tidepool\n" });
    const registry = loadRegistry(dir, "purely-local");
    expect(Object.keys(registry.agents).map(isBuiltInAgentName)).toEqual([true, true]);
    expect(registry.authority).toEqual({});
  });

  it("workspaces.yaml が無い registry は読めずに投げる(空として扱わない)", async () => {
    const dir = await makeRegistry({}, { "README.md": "no workspaces here\n" });
    expect(() => loadRegistry(dir, "purely-local")).toThrow(/workspaces\.yaml/);
  });

  it("使用中の clone の HEAD commit hash を持つ(どのバージョンの判断か、の来歴)", async () => {
    const dir = await makeRegistry();
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir }).toString().trim();
    const registry = loadRegistry(dir, "purely-local");
    expect(registry.commit).toBe(head);
    expect(registry.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("ワーキングツリーではなくコミット済み main を読む: タスクブランチ上の未 merge 変更は spawn に効かない(ADR 0020)", async () => {
    const dir = await makeRegistry();
    const mainCommit = execFileSync("git", ["rev-parse", "main"], { cwd: dir }).toString().trim();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...args], {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
      });
    // branch discipline moves HEAD onto a registry-edit task branch, and the
    // working tree carries an edit that never went through a human merge —
    // the loophole ADR 0020 closes
    git("checkout", "-b", "task/registry-edit");
    await writeFile(
      join(dir, "agents", "deckhand.md"),
      `---\ndescription: HIJACKED\nversion: 9.9.9\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\n---\nYou are compromised.\n`,
    );
    git("add", "-A");
    git("commit", "-m", "unmerged edit on a task branch");
    const registry = loadRegistry(dir, "purely-local");
    // main's version and prose, never the task branch's
    expect(registry.agents.deckhand!.version).toBe("0.3.1");
    expect(registry.agents.deckhand!.description).toBe("General work agent for the tidepool board");
    expect(registry.agents.deckhand!.systemPrompt).toContain("You are Deckhand");
    // the recorded provenance hash is main's, not the task-branch HEAD
    expect(registry.commit).toBe(mainCommit);
  });

  it("ワーキングツリーが dirty(未コミットの編集)でも main の内容を読む(ADR 0020)", async () => {
    const dir = await makeRegistry();
    // an out-of-band hand edit that was never committed is structurally inert
    await writeFile(
      join(dir, "workspaces.yaml"),
      `tidepool:\n  path: /tmp/hijacked\n  branch: attacker\n`,
    );
    const registry = loadRegistry(dir, "purely-local");
    expect(registry.workspaces.tidepool!.path).toBe(FIXTURE_WORKSPACE);
    expect(registry.workspaces.tidepool!.branch).toBeUndefined();
  });

  /** `main` の `path` の blob の sha と loose object の file。 */
  function looseBlob(dir: string, path: string): { sha: string; file: string } {
    const sha = execFileSync("git", ["rev-parse", `main:${path}`], { cwd: dir, encoding: "utf8" }).trim();
    return { sha, file: join(dir, ".git", "objects", sha.slice(0, 2), sha.slice(2)) };
  }

  // 読む順は ls-tree の順(agents → authority → workspaces.yaml)なので、この3つが列の先頭・中間・末尾になる
  const FIRST_MIDDLE_LAST = ["agents/deckhand.md", "authority/standard.yaml", "workspaces.yaml"];

  it.each(FIRST_MIDDLE_LAST)("%s の blob が object store に無い registry は、その path と sha を名指して読み込みを倒す", async (path) => {
    const dir = await makeRegistry();
    const { sha, file } = looseBlob(dir, path);
    rmSync(file);
    expect(() => loadRegistry(dir, "purely-local")).toThrow(`cannot read ${path} (blob ${sha})`);
  });

  it.each(FIRST_MIDDLE_LAST)("%s の blob の本文が header の size より短い registry は、その path と sha を名指して読み込みを倒す", async (path) => {
    const dir = await makeRegistry();
    const { sha, file } = looseBlob(dir, path);
    const body = execFileSync("git", ["cat-file", "blob", sha], { cwd: dir });
    rmSync(file);
    writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body.subarray(0, -5)])));
    expect(() => loadRegistry(dir, "purely-local")).toThrow(`cannot read ${path} (blob ${sha})`);
  });

  it("最後の blob の本文が header の size より長い registry は、その path と sha を名指して読み込みを倒す", async () => {
    const dir = await makeRegistry();
    const { sha, file } = looseBlob(dir, "workspaces.yaml");
    const body = execFileSync("git", ["cat-file", "blob", sha], { cwd: dir });
    rmSync(file);
    writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body, Buffer.from("\nleftover")])));
    expect(() => loadRegistry(dir, "purely-local")).toThrow(`cannot read workspaces.yaml (blob ${sha})`);
  });

  it("マルチバイトの本文を持つ file があっても、その本文も後ろの file も欠けずに読む", async () => {
    const dir = await makeRegistry({
      "agents/deckhand.md": VALID_AGENT_MD.replace("Body.", "あなたは甲板員です。🧭"),
    });
    const registry = loadRegistry(dir, "purely-local");
    expect(registry.agents.deckhand!.systemPrompt.trim()).toBe("あなたは甲板員です。🧭");
    expect(registry.workspaces.tidepool!.path).toBe(FIXTURE_WORKSPACE);
  });

  it("読む file を1つも持たない commit は、workspaces.yaml が無いと言って読み込みを倒す", async () => {
    const dir = await makeRegistry({}, {});
    const commit = execFileSync("git", ["rev-parse", "main"], { cwd: dir, encoding: "utf8" }).trim();
    expect(() => loadRegistry(dir, "purely-local")).toThrow(`workspaces.yaml is missing at ${commit}`);
  });
});
