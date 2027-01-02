import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { platform } from "node:process";
import { expect, it, vi } from "vitest";
import type { CreateAgentInput } from "../src/agent-create.js";
import { writeRegistryMark } from "../src/belonging-mark.js";
import type { CodexAppServerProbe } from "../src/codex-app-server.js";
import { openDb } from "../src/db.js";
import { executionSettingsFor } from "../src/execution-setting.js";
import { GitHubAuth } from "../src/github-auth.js";
import { openQuarantineValues, QUARANTINES } from "../src/quarantine.js";
import { InvalidAgentDefinitionError, UnknownAgentError } from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable.js";
import type { ServerOptions, WorkerFactory } from "../src/server.js";
import {
  type BoardComposition,
  buildCodexWorkerOptions,
  buildServerOptions,
  buildWorkerFactory,
  buildWorkerOptions,
  buildWorkerSessionOptions,
  declaredRegistryMode,
  WATCHDOG,
} from "../src/server-options.js";
import type { Task } from "../src/tasks.js";
import { TranscriptStore } from "../src/transcript-store.js";
import { restoreBaseline } from "../src/workspace.js";
import { composition } from "./board-composition.js";
import { asBoardCall, boardCallStream, CLI_ENVELOPE_USAGE, closedCodexSkillsCall, containerHarness, FakeClock, FakeContainerRuntime, fakeContainers, healthyOpenai, recordingSpawn, withHealthyUsage } from "./fakes.js";
import { api, type BootOptions, bootTidepool, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, initWorkspaceCheckout, leaveBaseline, makeWorkspace, questions, queueWork, recordCheckoutAtWorkspace, servedQuarantineQuestion } from "./harness.js";
import { breakRegistry, commitWorkspaceDeletion, makeRegistry, makeRemoteBackedRegistry, setWorkspaceEntry } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 盤面1台ぶんの入力。渡すのは env 由来のスカラと、合成 root でしか作れない
 *  部品だけで、**口の一覧はここには無い** —— 一覧を持つのは `buildServerOptions` と
 *  `buildWorkerSessionOptions` / `buildWorkerOptions` / `buildCodexWorkerOptions` だけである。
 *
 *  ADR 0041 §1 はこれを「`ServerOptions` のキーを1つも含まない」と書き、再演は
 *  **構造的に**不可能だとしていたが、**それは文字通りには成立していない**
 *  (ADR 0043 の訂正): `dbPath` / `port` / `mcpPort` / `credential` / `clock` /
 *  `auditorName` は同名同義のまま残っている。したがってこのテストを守っている
 *  のは入力の型の純度ではなく、**下の実行時の突き合わせ**そのものである
 *  —— 口を1つ落とせばその名前で落ちる、という性質のほうを信頼すること。
 *
 *  `registryDir` は未設定にする: registry 由来の口がすべてそこ1つに掛かって
 *  いるので、ディスクを一切触らずに本番と同じ組み立てを走らせられる。 */
/** 合成に db を渡す(ADR 0110: 実行設定の表を読む resolver が合成時に要る)。
 *  この suite が観測するのは口の一覧であって行ではないので、in-memory で足りる。 */
function buildOptions(board: BoardComposition) {
  return buildServerOptions(board, openDb(":memory:"));
}

/** 盤面の起動が `WorkerFactory` に渡すもの。口の一覧を見る検査だけが使い、中身は動かさない。 */
const bootDeps = (over: Partial<Parameters<WorkerFactory>[0]> = {}): Parameters<WorkerFactory>[0] => ({
  db: openDb(":memory:"),
  clock: new FakeClock(),
  reclaimTimeout: 1,
  ...containerHarness(fakeContainers()),
  githubIdentity: false,
  checkBoardSandbox: async () => ({ available: true, programs: { available: true }, browser: { available: true } }),
  takeBoardSandboxRefusals: () => ({}),
  openaiUsage: undefined,
  onSpawnFailed: () => {},
  onRecordContainerFailed: () => {},
  onPickupStopped: () => {},
  onWorkerExited: () => {},
  onSessionCloseStep: () => {},
  transcripts: new TranscriptStore("/nonexistent/worker-logs"),
  ...over,
});

// ADR 0512 決定2: 起動時の復旧が Codex の spawn ごとの HOME の置き場を task の接頭辞で掃く —— 合成はその置き場を盤面へ渡す
it("合成は盤面の家の Codex の HOME の置き場を盤面の復旧へ渡す", async () => {
  const options = await buildOptions({ ...composition(), codexHomesDir: "/srv/boards/scratch/codex-homes" });
  expect(options.codexHomesDir).toBe("/srv/boards/scratch/codex-homes");
});

// 無い path は検査が黙って飛ばすので、綴りの誤りはここでしか見えない(ADR 0556 決定3)
it("盤面の sandbox から読めないことを確かめる資格情報の file は、盤面・Harness・盤面を入れた人の置き場の全部", async () => {
  vi.stubEnv("HOME", "/home/owner");
  const home = "/home/owner/.tidepool/board";
  const options = await buildOptions({
    ...composition(),
    homeCredentials: { apiTokenFile: `${home}/api-token`, hostRelaySecretFile: `${home}/host-relay-secret`, proxiedMcpTokensFile: `${home}/proxied-mcp-tokens.yaml` },
    githubTokenFile: "/home/owner/.tidepool/github-token",
    moonshotApiKeyFile: "/home/owner/.tidepool/moonshot-api-key",
    codexHome: `${home}/codex`,
  });
  vi.unstubAllEnvs();
  expect(Object.values(options.credentialFiles).sort()).toEqual([
    "/etc/default/tidepool",
    "/home/owner/.claude/.credentials.json",
    "/home/owner/.config/gh/hosts.yml",
    "/home/owner/.tidepool/board/api-token",
    "/home/owner/.tidepool/board/codex/auth.json",
    "/home/owner/.tidepool/board/host-relay-secret",
    "/home/owner/.tidepool/board/proxied-mcp-tokens.yaml",
    "/home/owner/.tidepool/env",
    "/home/owner/.tidepool/github-token",
    "/home/owner/.tidepool/moonshot-api-key",
  ]);
});

it("Codex の実測した required MCP 起動失敗は合成された口を通り、到達性の確認1枚だけで todo へ戻る(ADR 0331)", async () => {
  const workspace = await tempDir("codex-required-mcp-work-");
  git(workspace, "init", "-b", "main");
  const registryDir = await makeRegistry({
    "agents/codex-agent.md": "---\ndescription: Codex agent\nversion: 1.0.0\nauthority: standard\nprovider: openai\nskills: []\n---\nCodex worker.",
    "workspaces.yaml": `work:\n  path: ${workspace}\n`,
  });
  const board = { ...composition(), registryDir, workspaceName: "work", defaultAgentName: "codex-agent", codexHome: await tempDir("codex-required-mcp-home-"), codexHomesDir: await tempDir("codex-required-mcp-homes-") };
  const proc = recordingSpawn();
  const t = await bootTidepool({
    containerRuntime: new FakeContainerRuntime(proc.spawn),
    openaiUsage: healthyOpenai,
    taskExecutionCandidates: (task) => executionSettingsFor(t.db, { provider: ["openai"] }, task),
    workerAdapter: (deps) => {
      const worker = buildWorkerFactory(board)({ ...deps, boardCall: closedCodexSkillsCall() });
      // scheduler の準備は task の checkout を開いてから spawn する(ADR 0356 決定2)。この盤面は workspace を追跡しないので、
      // 開いた event だけを registry の workspace の在り処で先に置く
      const start = worker.start.bind(worker);
      worker.start = (task, ...rest) => {
        recordCheckoutAtWorkspace(deps.db, task, { dir: registryDir, mode: "purely-local" }, "work", board.workspacesDir);
        return start(task, ...rest);
      };
      return withHealthyUsage(worker, deps.clock);
    },
  });
  try {
    const task = queueWork(t, "required MCP unavailable");
    await t.clock.advance(HOUR);
    const signature = "Failed to initialize session: required MCP servers failed to initialize: tidepool: Mcp error: -32601: Method not found (code -32603)";
    proc.processes[0]!.stderr.write(signature);
    proc.emitExit(1, null);
    await new Promise((resolve) => setImmediate(resolve));

    const [question, ...more] = await questions(t);
    expect(more).toEqual([]);
    expect([question.question_quarantine_kind, question.question_quarantine_value]).toEqual(["workerMcpReachability", "codex"]);
    expect(question.purpose).toContain(signature);
    expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("todo");
  } finally {
    await t.stop();
  }
});

// ADR 0052 決定3 の宣言そのもの。main.ts の三項をここへ引き出してあるのは、
// **main.ts が import した瞬間に盤面が起動する top-level await のスクリプト**で、
// 向こうに置いた分岐はどのテストからも触れないからである(ADR 0041 §1 と同じ理由)。
it("registryDir を設定した盤面は remote-backed を宣言する。clone は覗かない(ADR 0052)", () => {
  expect({
    configured: declaredRegistryMode("/some/registry/clone"),
    absent: declaredRegistryMode(undefined),
  }).toEqual({ configured: "remote-backed", absent: "purely-local" });
});

it("usage resource は model 省略時にも Codex worker の実効既定 model を使う", async () => {
  const registryDir = await makeRegistry({
    "agents/codex-agent.md": `---
description: Codex default model
version: 1.0.0
authority: standard
provider: openai
skills: []
---
Codex agent.
`,
  });
  const options = await buildOptions({
    ...composition(),
    registryDir,
    workspaceName: "tidepool",
    defaultAgentName: "codex-agent",
  });

  expect(options.taskExecutionCandidates?.({ assignee: null, interview_target_id: null } as Task)).toMatchObject([
    { provider: "openai", model: "gpt-6.1-terra" },
  ]);
});

// spawn がどの ref を読むかは worker options の口に載っていなければ決まらない
// (ADR 0043: 口の一覧を持つ唯一の場所)。落とすと worker はローカル main へ落ち、
// 盤面側の resolver だけが remote を読む——という ADR 0052 が直した壊れ方に戻る。
it("worker options は宣言された registryMode を運ぶ(ADR 0052 / ADR 0043)", async () => {
  const registryDir = await makeRegistry();

  const options = buildWorkerSessionOptions({ ...composition(), registryDir, registryMode: "remote-backed", workspaceName: "tidepool" }, bootDeps());

  expect(options.registry.mode).toBe("remote-backed");
});

it("remote-backed registry を宣言した盤面は到達性検査を持ち、registry clone の default branch も見る(ADR 0052 / ADR 0377 決定7)", async () => {
  const { registryDir } = await makeRemoteBackedRegistry();
  git(registryDir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
  // 起動時の検査も同じ食い違いで騒ぐ(fail-open)ので、その1行は黙らせる
  const error = vi.spyOn(console, "error").mockImplementation(() => {});

  const options = await buildOptions({
    ...composition(),
    registryDir,
    registryMode: "remote-backed",
    workspaceName: "tidepool",
  });

  expect(await options.registryAvailability!()).toEqual({
    available: false,
    reason: `the registry clone's origin/HEAD does not point at origin/main. In ${registryDir}, run \`git remote set-head origin main\`.`,
  });
  error.mockRestore();
});

// Codex のレビュー指摘そのものの筋書き。`git remote remove` は remote-tracking ref
// も一緒に消すので、**quarantine question 自身が人間に促す修理**(credential や URL
// を直すための remote の張り直し)の直後がこの状態になる。ここで起動を拒むと、
// ADR 0036 が復旧経路と定めた人間面ごと開かない —— 機能が指示した修理手順を機能
// 自身が塞ぐ。起動時 refresh を `startServer` ではなく合成 root の先頭に置くのは
// このためで、`workspace` はここで即座に registry を読む。
it("origin/main がまだ無い remote-backed 盤面でも、起動時 refresh が先に走って合成できる(ADR 0052)", async () => {
  const { registryDir } = await makeRemoteBackedRegistry();
  // remote は生きているが tracking ref だけが無い = 張り直した直後の姿
  execFileSync("git", ["update-ref", "-d", "refs/remotes/origin/main"], { cwd: registryDir });

  const options = await buildOptions({
    ...composition(),
    registryDir,
    registryMode: "remote-backed",
    workspaceName: "tidepool",
  });

  // 組み込みの fugu も同じ map に乗る(ADR 0117 決定2)が、roster には現れない(ADR 0235 決定1)
  expect(options.listAgents?.().map((agent) => agent.name)).toEqual(["deckhand"]);
});

// 決定4 の fail-open。remote へ届かないこと自体は起動を拒む理由にならない —— 床は
// pickup ゲートの1枚だけで、ここは騒ぐだけである。
it("起動時 refresh が失敗しても合成は落ちず、理由を1度だけ警告し、盤面が止まるとは予告しない(ADR 0052 / ADR 0553)", async () => {
  const { registryDir } = await makeRemoteBackedRegistry();
  execFileSync("git", ["remote", "set-url", "origin", "/nonexistent/registry-remote"], {
    cwd: registryDir,
  });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});

  const options = await buildOptions({
    ...composition(),
    registryDir,
    registryMode: "remote-backed",
    workspaceName: "tidepool",
  });

  expect({
    composed: options.listAgents?.().map((agent) => agent.name),
    warnings: error.mock.calls.length,
    warning: error.mock.calls.flat().join(" "),
  }).toMatchObject({
    composed: ["deckhand"],
    warnings: 1,
    warning: expect.stringMatching(/^\[registry\] startup registry check failed; the board is starting anyway and reads the registry again before it starts a task: the registry remote main could not be refreshed/),
  });
  error.mockRestore();
});

// ローカル `main` は fixture のまま据え置き、変更はリモートにだけ載せる —— PR が
// GitHub 上で merge され、ホストの checkout はまだ動いていない状態そのもの。
it("remote-backed の registry resolver は origin/main の内容を返す(ADR 0052)", async () => {
  const { registryDir, publish } = await makeRemoteBackedRegistry();
  publish(
    "agents/deckhand.md",
    `---\ndescription: Definition from remote main\nversion: 0.4.0\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\n---\nRemote definition.\n`,
    "remote registry definition",
  );

  const options = await buildOptions({
    ...composition(),
    registryDir,
    registryMode: "remote-backed",
    workspaceName: "tidepool",
  });

  expect(options.listAgents?.()[0]?.description).toBe("Definition from remote main");
});

it("workspaceEntryAt は記録した registry の commit のエントリを返す —— その後の宣言は混ざらない(ADR 0453 決定4)", async () => {
  const registryDir = await makeRegistry();
  const options = await buildOptions({ ...composition(), registryDir, workspaceName: "tidepool" });
  const { registry_commit } = options.resolveWorkspace!(null);
  setWorkspaceEntry(registryDir, "tidepool", "notes", "declared later");

  expect(options.workspaceEntryAt!(registry_commit!, "tidepool")).toMatchObject({ notes: "run npm install before first use" });
  expect(options.workspaceEntryAt!(options.resolveWorkspace!(null).registry_commit!, "tidepool")).toMatchObject({ notes: "declared later" });
  expect(options.workspaceEntryAt!(registry_commit!, "toString")).toBeUndefined();
});

// ADR 0403 決定5: 止まりを立てるのは registry の読み込みの1点で、読み手の数や経路に依らない
it("registry が読めなくなると、組み立てた読み口のどれから読んでも registryUnreadable が1枚だけ立つ —— remote の無い盤面でも", async () => {
  const registryDir = await makeRegistry();
  const task = { assignee: null, interview_target_id: null, type: "work" } as unknown as Task;
  const readers: Array<(options: ServerOptions) => unknown> = [
    (options) => options.resolveWorkspace!(null),
    (options) => options.resolveAuthority!(null, "work"),
    (options) => options.agentRegistered!("deckhand"),
    (options) => options.agentDefinitionFailure!("deckhand"),
    (options) => options.resolvesToBuiltIn!("fugu"),
    (options) => options.isProtectedWorkspace!("tidepool"),
    (options) => options.listAgents!(),
    (options) => options.registryCandidates!(),
    (options) => options.agentAdmin!.authorityProfiles!(),
    (options) => options.taskExecutionCandidates(task),
    (options) => options.quarantineResolvers!.providerAuth!(["anthropic"]),
    (options) => options.quarantineResolvers!.harnessContainment!(["claude-code"]),
  ];
  // 読み口ごとに盤面の DB を分ける —— DB を持たずに配線された読み口は、ほかの読み口の止まりに隠れない
  const boards = await Promise.all(readers.map(async () => {
    const db = openDb(":memory:");
    return { db, options: await buildServerOptions({ ...composition(), registryDir, workspaceName: "tidepool", defaultAgentName: "deckhand" }, db) };
  }));
  breakRegistry(registryDir);

  const raised = readers.map((read, i) => {
    const { db, options } = boards[i]!;
    expect(() => read(options)).toThrow(RegistryUnreadableError);
    expect(() => read(options)).toThrow(RegistryUnreadableError);
    return openQuarantineValues(db, "registryUnreadable");
  });

  expect(raised).toEqual(readers.map(() => [null]));
});

// ADR 0442 決定1: agent の verb に渡す読みは同じ registry を読むが、止まりを立てない —— 文も止まりを告げない(決定5)
it.each([
  ["読めなくなると", (registryDir: string) => void breakRegistry(registryDir), "tidepool: [unclosed"],
  ["別の家を指すと", (registryDir: string) => {
    writeRegistryMark(registryDir, "another-board-home");
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qam", "mark another board home"], { cwd: registryDir });
  }, "another-board-home"],
])("registry が%s、verb に渡す読み口はどれも registryUnreadable を立てずに投げる", async (_case, spoil, fragment) => {
  const registryDir = await makeRegistry();
  const db = openDb(":memory:");
  const { verbRegistryReads } = await buildServerOptions({ ...composition(), registryDir, workspaceName: "tidepool", defaultAgentName: "deckhand" }, db);
  const task = { assignee: null, interview_target_id: null, type: "work" } as unknown as Task;
  const readers: Record<keyof NonNullable<ServerOptions["verbRegistryReads"]>, () => unknown> = {
    resolveWorkspace: () => verbRegistryReads!.resolveWorkspace!(null),
    resolveAuthority: () => verbRegistryReads!.resolveAuthority!(null, "work"),
    agentRegistered: () => verbRegistryReads!.agentRegistered!("deckhand"),
    resolvesToBuiltIn: () => verbRegistryReads!.resolvesToBuiltIn!("fugu"),
    isProtectedWorkspace: () => verbRegistryReads!.isProtectedWorkspace!("tidepool"),
    listAgents: () => verbRegistryReads!.listAgents!(),
    agentAdmin: () => verbRegistryReads!.agentAdmin!.list!(),
    taskExecutionCandidates: () => verbRegistryReads!.taskExecutionCandidates!(task),
    proxiedServers: () => verbRegistryReads!.proxiedServers!(),
  };
  for (const read of Object.values(readers)) expect(read).not.toThrow();
  spoil(registryDir);

  const thrown = Object.values(readers).map((read) => {
    try {
      return read();
    } catch (err) {
      return err;
    }
  });
  await new Promise((resolve) => setImmediate(resolve));

  for (const err of thrown) {
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RegistryUnreadableError);
    expect((err as Error).message).toContain("the board could not read the registry");
    expect((err as Error).message).not.toContain("stopped");
  }
  expect((thrown[0] as Error).message).toContain(fragment);
  expect(openQuarantineValues(db, "registryUnreadable")).toEqual([]);
});

/** 合成 root が組んだ下書きの口と、それが model へ送った prompt。model は `answer` を返す。 */
async function composedDraft(registryDir: string, answer: { current: object }) {
  const db = openDb(":memory:");
  const options = await buildServerOptions({ ...composition(), registryDir, workspaceName: "tidepool", defaultAgentName: "deckhand" }, db);
  const prompts: string[] = [];
  const call = asBoardCall(async (spec: { input: string }) => {
    prompts.push(spec.input);
    return { exitCode: 0, stdout: boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(answer.current) }), stderr: "" };
  });
  return { db, options, prompts, draft: options.boardCallers!(call).draftClient! };
}
const DRAFTED = { title: "t", purpose: "p", completion_criteria: "c" };

it("盤面を組んだ後に registry へ足した agent と workspace が、次の task の下書きの prompt に載る", async () => {
  const registryDir = await makeRegistry();
  const { options, prompts, draft } = await composedDraft(registryDir, { current: DRAFTED });
  await options.agentAdmin!.create!({ name: "keeper", authority: "standard", provider: "anthropic", description: "d", skills: [], systemPrompt: "" });
  setWorkspaceEntry(registryDir, "lagoon", "path", "/nonexistent/lagoon");

  await draft.draftTask("dump", "English");

  expect(prompts).toEqual([expect.stringContaining("Known assignees: deckhand, keeper, human. Known workspaces: tidepool, lagoon. ")]);
});

// ADR 0403 決定5: 人間の要求も読み込みの1点を通り、その場でエラーが返る
it("盤面を組んだ後に registry が読めなくなると、task の下書きは model を呼ばずに失敗して registryUnreadable を立て、候補を使わない完了の下書きと issue の検査は registry を読まずに答える", async () => {
  const registryDir = await makeRegistry();
  const answer = { current: {} };
  const { db, prompts, draft } = await composedDraft(registryDir, answer);
  breakRegistry(registryDir);

  await draft.draftCompletion("dump", "English", []);
  answer.current = { ok: true };
  await draft.inspectIssue({ title: "t", body: "b", comments: [] });
  expect({ calls: prompts.length, stops: openQuarantineValues(db, "registryUnreadable") }).toEqual({ calls: 2, stops: [] });

  answer.current = DRAFTED;
  await expect(draft.draftTask("dump", "English")).rejects.toThrow(RegistryUnreadableError);
  expect({ calls: prompts.length, stops: openQuarantineValues(db, "registryUnreadable") }).toEqual({ calls: 2, stops: [null] });
});

// 同じ接続しか無いので、止まりは transaction を抜けた後に立て直される —— 観測は1 tick 後
it("registry の読み込みを transaction の中で呼んで rollback しても、registryUnreadable は残る", async () => {
  const registryDir = await makeRegistry();
  const db = openDb(":memory:");
  const options = await buildServerOptions({ ...composition(), registryDir, workspaceName: "tidepool", defaultAgentName: "deckhand" }, db);
  breakRegistry(registryDir);

  expect(db.transaction(() => options.listAgents!())).toThrow(RegistryUnreadableError);
  await new Promise((resolve) => setImmediate(resolve));

  expect(openQuarantineValues(db, "registryUnreadable")).toEqual([null]);
});

// 起動時の読み(盤面自身の workspace・boot の一斉検査)は騒ぐだけ(ADR 0052 決定4)—— 床は pickup の門
it("registry が読めない盤面の起動は組み立てを拒まず、騒いで registryUnreadable を1枚立てる", async () => {
  const registryDir = await makeRegistry();
  breakRegistry(registryDir);
  const db = openDb(":memory:");
  const error = vi.spyOn(console, "error").mockImplementation(() => {});

  const options = await buildServerOptions({ ...composition(), registryDir, workspaceName: "tidepool", defaultAgentName: "deckhand" }, db);
  options.boardCallers?.(asBoardCall(async () => null));
  // boot の一斉検査は列挙の失敗を握ってログに落とす(sweepBoardStateOverlap)
  expect(() => options.boardState!.listWorkspaces()).toThrow(RegistryUnreadableError);

  expect({
    workspace: options.workspace,
    warned: error.mock.calls.map((call) => call.join(" ")),
    stops: openQuarantineValues(db, "registryUnreadable"),
  }).toEqual({
    workspace: undefined,
    warned: [expect.stringContaining("own workspace could not be read at startup")],
    stops: [null],
  });
  error.mockRestore();
});

// ADR 0436 決定1: 盤面は常に家の中の registry clone を指す —— clone の dir が無い家は registry の無い盤面ではなく、registry が読めない盤面
it("家の registry clone の dir が無い盤面の起動は組み立てを拒まず、registryUnreadable を1枚立てる", async () => {
  const registryDir = join(await tempDir("tidepool-home-without-clone-"), "registry");
  const db = openDb(":memory:");
  const error = vi.spyOn(console, "error").mockImplementation(() => {});

  const options = await buildServerOptions({ ...composition(), registryDir, registryMode: declaredRegistryMode(registryDir), workspaceName: "tidepool", defaultAgentName: "deckhand" }, db);

  expect(() => options.listAgents!()).toThrow(RegistryUnreadableError);
  expect(openQuarantineValues(db, "registryUnreadable")).toEqual([null]);
  error.mockRestore();
});

// 盤面自身の workspace を持たずに起動した盤面は、既定の workspace 名を持たない —— 直しても再起動までは再開しない
it("起動時に盤面自身の workspace を読めなかった盤面は、registry を直しても判定が再起動を求めて不成立のまま", async () => {
  const registryDir = await makeRegistry();
  const repair = breakRegistry(registryDir);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const options = await buildServerOptions({ ...composition(), registryDir, workspaceName: "tidepool", defaultAgentName: "deckhand" }, openDb(":memory:"));
  repair();

  expect(await options.registryAvailability!()).toEqual({
    available: false,
    reason: "the board started without its own workspace because the registry could not be read at startup; restart the board, then answer",
  });
});

const source = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

/** `src/<file>` の `export interface <name>` から、**インターフェース直下**
 *  (インデント2)の任意フィールド名を読む。ソースを読み直すのが要点である ——
 *  型を import すると、テストが観測するのは自分が書いた期待値の写しになる。
 *  入れ子のフィールド(`boardState` の中身はインデント4)は拾わない。 */
function optionalFields(file: string, name: string): string[] {
  const s = source(file);
  const rest = s.slice(s.indexOf(`export interface ${name} {`));
  const body = rest.slice(0, rest.indexOf("\n}\n"));
  return [...body.matchAll(/^ {2}(\w+)\?:/gm)].flatMap((m) => (m[1] ? [m[1]] : []));
}

// #172 そのもの。本番の盤面は watchdog を**必ず**持つ — 持たない盤面は、詰まった
// セッションが唯一の slot を握ったまま誰にも回収されない盤面である。
it("組み立てられたオプションは watchdog を持つ(#172)", async () => {
  const options = await buildOptions(composition());

  expect(options.watchdog).toBe(WATCHDOG);
});

// 値は「一晩を無駄にしない上限」と「正常な長時間タスクを殺さない下限」の間の判断で
// あって導出ではないので、動かすときに目に入るようここで固定する。すべて分単位に
// 量子化される — WATCHDOG_TICK が 60秒なので、それ未満の差は tick に丸められる。
it("時間リミットは work=90分 / review=45分 / memory_repair・routing_repair=90分(work と同じ、ADR 0272 決定4 / ADR 0279 決定4)、猶予は 1 tick(#172)", () => {
  expect(WATCHDOG).toEqual({
    timeLimits: { work: 90 * 60_000, review: 45 * 60_000, memory_repair: 90 * 60_000, routing_repair: 90 * 60_000, interview: 45 * 60_000 },
    grace: 60_000,
  });
});

// question に値を書いても**死んだ設定**にしかならない: pickup の抽出が
// `t.type <> 'question'` で question を外し(tasks.ts の `nextSlotTask`)、
// `in_progress` を立てるのは `pickupTask` だけなので、watchdog の tick が
// question 型のタスクを見ることは起こり得ない。キーの不在そのものを主張するのは、
// 将来の読者が「watchdog が question も governs する」と読める1行を足さないため。
// (`question: undefined` でも挙動は同じ — watchdog.ts は `limit === undefined`
// で抜ける。ここで見張っているのは挙動ではなく含意である。)
it("question には時間リミットを持たせない(#172)", () => {
  expect("question" in WATCHDOG.timeLimits).toBe(false);
});

/** #172 の穴は「型が任意で、テスト盤面だけが渡していた」ために誰にも気づかれ
 *  なかった。ServerOptions の任意フィールドを**ソースから読み直して**、本番が
 *  実際に組み立てたオブジェクトと突き合わせるので、口を1つ落とせばその名前で
 *  ここが落ちる。 */
it("ServerOptions の任意フィールドは authority を除いて全て組み立てられる(#172)", async () => {
  const optional = optionalFields("server.ts", "ServerOptions");
  // 走査そのものが壊れていないことの control。件数だけでは正規表現が**部分的に**
  // 効かなくなった場合を見逃すので、性質の違う3つを名指しで要求する:
  // 素の口・短縮記法で渡される口・入れ子の口。
  expect(optional).toEqual(expect.arrayContaining(["watchdog", "github", "harnessContainment"]));

  // Board call を撃つ口は Board call の口を受け取って組まれる(ADR 0136)ので、組んだ
  // 結果のキーも「組み立てられた」に数える —— 数えなければ、そこに落ちた口を見逃す。
  const built = await buildOptions(composition());
  const emitted = new Set([...Object.keys(built), ...Object.keys(built.boardCallers?.(asBoardCall(async () => null)) ?? {})]);
  // 意図的な不在は `authority` だけ(ADR 0012 / issue #36 の `resolveAuthority` に
  // 置換済み)。**この期待値は src ではなくここに置く** — 除外を1つ増やすことは
  // 「その口は本番で永久に立たない」という宣言であり、#172 と同じ穴を開け直す
  // 行為でもあるので、src 側の1行で自動的に緑へ戻せてはいけない。
  expect(optional.filter((key) => !emitted.has(key))).toEqual(["authority"]);
});

/** 上の網羅はトップレベルの口しか数えない。resolver の map は1つの口に畳まれているので、
 *  その中の1行を落としても上は緑のまま、その kind の quarantine が何も止めなくなる
 *  (ADR 0137 決定6)。値が agent 名でない資源単位の行は、すべて合成 root が埋める。 */
it("合成 root の quarantineResolvers は、値が agent 名でない assignee 群単位の行をすべて埋める", async () => {
  const built = await buildOptions(composition());
  const needed = QUARANTINES.filter((row) => row.scope === "assignees" && row.kind !== "agent").map(
    (row) => row.kind,
  );

  expect(Object.keys(built.quarantineResolvers ?? {}).sort()).toEqual([...needed].sort());
});

/** 上の網羅は `buildServerOptions` の戻り値を見ている。main.ts がその戻り値で
 *  盤面を起こしていなければ空振りする —— そして main.ts は top-level await の
 *  スクリプトなので、import して確かめることができない(import した瞬間に盤面が
 *  起動する)。残る観測手段はソースである。
 *
 *  主張するのは呼び出しの**形**ではなく2点だけ: 組み立てを経由していること、
 *  そして口の一覧が main.ts に戻っていないこと。中間変数を挟むリファクタでは
 *  赤くならない。 */
it("main.ts は buildServerOptions が組み立てたオプションで盤面を起こす(#172)", () => {
  const main = source("main.ts");

  expect(main).toMatch(/\bbuildServerOptions\(/);
  expect(main).not.toMatch(/startServer\(\s*\{/);
});

/** ADR 0043 / issue #33: 同じ網羅を **worker options 層**にも掛ける。
 *
 *  ADR 0041 は `ClaudeWorkerOptions` を「#172 の類ではない」と除外していたが、
 *  その根拠は当時の任意フィールドが `spawn` / `pty` / `enumerateSkills` ——
 *  **不在 = 実物を使う**というテスト用の注入 seam —— だけだったことにある。
 *  `moonshotApiKeyFile` などは機能そのもので、渡し忘れは型にも起動にも出ない:
 *  盤面の検査は設定された path の鍵を見て健康と答えるのに、spawn だけが既定の path を読む ——
 *  鍵が無ければ moonshot の worker だけが起動に失敗し、別の鍵があれば黙ってそれで走る。
 *  除外一覧をテスト側に置くのは ADR 0041 §3 と同じ理由 —— 除外を1つ増やすことは
 *  「その口は本番で永久に立たない」という宣言だからである。 */
it("ClaudeWorkerOptions の任意フィールドは、テスト用の注入 seam を除いて全て組み立てられる(ADR 0043)", () => {
  const optional = optionalFields("claude-worker.ts", "ClaudeWorkerOptions");
  // 走査が壊れていないことの control(server 側の網羅テストと同じ形)
  expect(optional).toEqual(expect.arrayContaining(["moonshotApiKeyFile", "pty", "cliVersion"]));

  const emitted = new Set(
    Object.keys(buildWorkerOptions(composition(), bootDeps())),
  );
  // 不在が正当なのは注入 seam の3つだけ(同梱集合の ping は ADR 0335 決定2)—— そこでの不在は「機能が静かに切れる」
  // ではなく「実プロセスを使う」を意味する(ADR 0027 の fake 注入の形)。#463 で
  // `spawn` はここから消えた: worker session の process 境界は容器機構(module の必須の
  // `containers`)の側にあり、adapter がそれを迂回して spawn する口はもう無い。
  expect(optional.filter((key) => !emitted.has(key))).toEqual(["pty", "enumerateSkills", "enumerateHostSkills"]);
});

/** 同じ網羅を `CodexWorkerOptions` にも掛ける(ADR 0261)。使用量の読み口は、渡し忘れれば
 *  「Codex の上限到達による exit が報告なき exit の failure question に落ちる」形で静かに壊れる。 */
it("CodexWorkerOptions の任意フィールドは全て組み立てられ、使用量の読み口は盤面の openaiUsage と同じ probe である(ADR 0043 / ADR 0261)", () => {
  const optional = optionalFields("codex-worker.ts", "CodexWorkerOptions");
  // 走査が壊れていないことの control
  expect(optional).toEqual(expect.arrayContaining(["usageProbe"]));

  const openaiUsage: CodexAppServerProbe = async () => ({ status: "unobservable", provider: "openai", cliVersion: null, reason: "fake" });
  const options = buildCodexWorkerOptions(composition(), bootDeps({ openaiUsage }));
  expect(optional.filter((key) => !Object.keys(options).includes(key))).toEqual([]);
  expect(options.usageProbe).toBe(openaiUsage);
});

/** 同じ網羅を worker session の module にも掛ける(ADR 0544 決定2: 盤面へ戻す口と、どの Harness でも同じ材料は module が持つ)。 */
it("WorkerSessionOptions の任意フィールドは全て組み立てられ、exit の口は盤面が渡したものである(ADR 0043)", async () => {
  const optional = optionalFields("worker-session.ts", "WorkerSessionOptions");
  // 走査が壊れていないことの control
  expect(optional).toEqual(expect.arrayContaining(["boardState", "reclaimTimeout"]));

  const registryDir = await makeRegistry();
  const onWorkerExited = () => {};
  const options = buildWorkerSessionOptions({ ...composition(), registryDir }, bootDeps({ onWorkerExited }));
  expect(optional.filter((key) => !Object.keys(options).includes(key))).toEqual([]);
  expect(options.onWorkerExited).toBe(onWorkerExited);
});

/** 上の網羅は `buildWorkerOptions` の戻り値を見ている。本番の worker がその
 *  リテラルで組まれていなければ空振りする —— ADR 0041 §4 の「テストは合成 root が
 *  組み立てたものを観測する」を、この層にも同じ形で適用する。
 *
 *  経由そのものは `ServerOptions.worker` の網羅(上の #172 のテスト)が既に
 *  押さえている: `buildServerOptions` が `buildWorkerFactory` を呼んで埋める口な
 *  ので、そこが切れれば必須フィールドとして型が落ちる。ここが足すのは**口の一覧が
 *  main.ts に戻っていないこと**だけ —— リテラルが向こうにあれば、上の網羅テストが
 *  観測するのはテスト自身が書いた複製にしかならない(#172 の構図が一段ずれて再現
 *  する)。 */
it("worker options の口の一覧は main.ts に戻っていない(ADR 0043)", () => {
  expect(source("main.ts")).not.toMatch(/new ClaudeCodeWorker\(/);
  // 本番の合成が実際にその一覧を使っていること(呼び出しの**形**は主張しない)
  expect(source("server-options.ts")).toMatch(/new ClaudeCodeWorker\(\s*buildWorkerOptions\(/);
  expect(source("server-options.ts")).toMatch(/new CodexWorker\(\s*buildCodexWorkerOptions\(/);
  expect(source("server-options.ts")).toMatch(/new WorkerSessions\(\s*buildWorkerSessionOptions\(/);
});

/** `quarantineResolvers` の2つの写像を実 registry から撃つ(#1013)。手書きの lambda で
 *  差し替えるテストしか無いと、導出が壊れても全部緑のまま起動時の検査が codex を
 *  黙って飛ばす。`agentMd()` は provider 行だけ違う agent の md を作る。
 *  組み込みの auditor / interviewer は provider を省略した展開(盤面が知る Provider 全部、ADR 0337 決定1)
 *  なので、どの Harness・Provider にも入る(名前は fugu / suzumedai)。 */
const agentMd = (provider: string) =>
  `---\ndescription: d\nversion: "1"\nauthority: standard\nprovider: ${provider}\nskills: []\n---\nbody\n`;
const BOTH_PROVIDERS = "\n  - anthropic\n  - openai";

async function quarantineResolversFor(files: Record<string, string>) {
  const registryDir = await makeRegistry(files);
  const options = await buildOptions({ ...composition(), registryDir, workspaceName: "tidepool", defaultAgentName: "deckhand" });
  return options.quarantineResolvers!;
}

it("harnessContainment は entry の Provider を正準 Harness に通し、どれか1つ該当すれば返す(#1013)", async () => {
  const { harnessContainment } = await quarantineResolversFor({
    "agents/gpt.md": agentMd("openai"),
    "agents/both.md": agentMd(BOTH_PROVIDERS),
  });
  // entry の名前を canonicalHarness に通さず比べる変異: "openai" !== "codex" で codex が空になり赤
  expect(harnessContainment?.(["codex"])).toEqual(["both", "gpt", "fugu", "suzumedai"]);
  // some → every の変異: both がどちらの Harness にも入らなくなって赤
  expect(harnessContainment?.(["claude-code"])).toEqual(["both", "deckhand", "fugu", "suzumedai"]);
});

it("harnessContainment は anthropic だけの registry では codex に組み込みだけを返す(#1013 / ADR 0337 決定1)", async () => {
  const { harnessContainment } = await quarantineResolversFor({});
  // 全 agent を返す / 絞り込みを落とす変異で赤(anthropic だけの deckhand は codex に入らない)
  expect(harnessContainment?.(["codex"])).toEqual(["fugu", "suzumedai"]);
});

it("harnessContainment は不正な定義の agent を throw せず除く(#1013)", async () => {
  const { harnessContainment } = await quarantineResolversFor({
    "agents/bogus.md": agentMd("bogus"),
  });
  // assertValidAgentDefinition の門を外すと canonicalHarness が未知の Provider で落ち、
  // throw して赤。registry の読み込みは倒れない(ADR 0097 決定3)
  expect(harnessContainment?.(["claude-code"])).toEqual(["deckhand", "fugu", "suzumedai"]);
});

it("providerAuth は entry の Provider 名を文字列のまま突き合わせ、どれか1つ該当すれば返す(#1013)", async () => {
  const { providerAuth } = await quarantineResolversFor({
    "agents/gpt.md": agentMd("openai"),
    "agents/both.md": agentMd(BOTH_PROVIDERS),
  });
  // some → every の変異: both が落ちて赤。全 agent を返す変異は下の anthropic 側で赤
  expect(providerAuth?.(["openai"])).toEqual(["both", "gpt", "fugu", "suzumedai"]);
  expect(providerAuth?.(["anthropic"])).toEqual(["both", "deckhand", "fugu", "suzumedai"]);
});

it("providerAuth は anthropic だけの registry では openai に組み込みだけを返す(#1013 / ADR 0337 決定1)", async () => {
  const { providerAuth } = await quarantineResolversFor({});
  // 常に全 agent を返す変異で赤
  expect(providerAuth?.(["openai"])).toEqual(["fugu", "suzumedai"]);
});

// #683 の再発の釘: 組み込みは省略の展開で openai にも乗る(ADR 0337 決定1)ので、実 registry の resolver は codex に常に誰かを返す。
// codex を入れていない盤面は Codex のログインも無いので、scheduler が openai を選ばないのと同じ資格情報の不在で起動時の検査も飛ばす
it("codex のログインが無い盤面は、実 registry の resolver が組み込みを codex に返しても、起動時に codex の Harness 検査で question を立てない(#683 / ADR 0116 決定4)", async () => {
  const options = await buildOptions({ ...composition(), registryDir: await makeRegistry(), workspaceName: "tidepool" });
  const checked: string[] = [];
  const t = await bootTidepool({
    quarantineResolvers: options.quarantineResolvers,
    codexHome: await tempDir("tidepool-codex-home-without-login-"),
    harnessContainment: async (harness) => {
      checked.push(harness);
      return harness === "codex" ? { available: false, reason: "codex was not found on PATH" } : { available: true };
    },
  });
  try {
    expect(options.quarantineResolvers!.harnessContainment!(["codex"])).not.toEqual([]);
    expect(checked).toEqual(["claude-code"]);
    expect(await questions(t)).toEqual([]);
  } finally {
    await t.stop();
  }
});

it("codex の Harness の封じ込め能力の検査は、Codex 自身の preflight に組まれる(ADR 0259 決定4)", async () => {
  const registryDir = await makeRegistry();
  const options = await buildOptions({ ...composition(), registryDir, workspaceName: "tidepool" });

  // composition() は codexOnPath: false —— probe を起こさず PATH の不在を答えるのは Codex の preflight だけ
  expect(await options.boardCallers?.(asBoardCall(async () => null)).harnessContainment?.("codex")).toEqual({
    available: false,
    reason: "Codex containment preflight failed: codex was not found on PATH when the board started",
  });
});

/** 上の網羅テストは `registryDir` 未設定で走る — registry 由来の口が**すべて**
 *  そこ1つに掛かっているので、13本の解決子はどれも早期 return しか通らない。
 *  つまりキーが揃っていることは分かっても、**どのキーにどの解決子が刺さって
 *  いるか**は何も分からない。`agentRegistered` と `isProtectedWorkspace` は
 *  どちらも `(name: string) => boolean` で、取り違えても型検査は黙る。
 *
 *  そこで registry を1つ立てて、解決子ごとに**別々の答え**を要求する。
 *  registry を配線する経路はここにしか無い(ADR 0027 の盤面ハーネスは
 *  `bootTidepool` 経由で、この組み立てを通らない)。 */
it("registry があるとき、各口には対応する解決子が刺さっている(#172)", async () => {
  // Protection opens each checkout. Git's cwd under /home can trigger the macOS automounter (#884).
  const [tidepool, guarded, workspacesDir] = await Promise.all([
    makeWorkspace("server-options-tidepool"),
    makeWorkspace("server-options-guarded"),
    tempDir("server-options-workspaces-"),
  ]);
  const derivedPath = join(workspacesDir, "derived");
  await mkdir(derivedPath);
  await initWorkspaceCheckout(derivedPath, "derived");
  const registryDir = await makeRegistry({
    // `guarded` は protected、`derived` は path を省く(ADR 0018 の基底ディレクトリ
    // 由来に落ちる)—— workspacesDir が正しく渡っていなければ後者が破綻する
    "workspaces.yaml":
      `tidepool:\n  path: ${tidepool.path}\n` +
      `guarded:\n  path: ${guarded.path}\n  protected: true\n` +
      "derived: {}\n",
  });
  // composition() の既定は "configured" —— ここだけ "default" に振ることで、
  // 一覧の口が定数を焼き付けている綴りと区別がつく(ADR 0082 決定2)
  const workspacesDirSource = "default" as const;
  // ADR 0024: 盤面の GitHub 身元。token ファイルは読まれるまで触られないので、実在
  // しないパスでも「身元を持つ盤面」を組める(同一性だけを見る下の assertion 用)
  const githubAuth = new GitHubAuth("/nonexistent/github-token");
  const options = await buildOptions({
    ...composition(),
    registryDir,
    workspacesDir,
    workspacesDirSource,
    githubAuth,
    // `workspaceName` と `defaultAgentName` と `auditorName` はどれも string で、
    // 取り違えても型検査は黙る。fixture に実在するのは前2つが指す名前だけなので、
    // 入れ替われば下の解決がそのまま失敗する。
    workspaceName: "derived",
    defaultAgentName: "deckhand",
  });
  const callers = options.boardCallers?.(asBoardCall(async () => null));

  // workspaceConfig: 盤面自身の workspace 名で解決され、path 省略なら
  // workspacesDir 由来に落ちる(ADR 0018)—— 名前と基底ディレクトリの両方を通す
  expect(options.workspace?.name).toBe("derived");
  expect(options.workspace?.path).toBe(derivedPath);
  // resolveWorkspace: タスクが名指しした workspace を優先し、null なら盤面自身へ
  expect(options.resolveWorkspace?.("tidepool").path).toBe(tidepool.path);
  expect(options.resolveWorkspace?.("derived").path).toBe(derivedPath);
  expect(options.resolveWorkspace?.(null).name).toBe("derived");
  // この2つは同じ型なので、取り違えるとここで初めて分かる
  expect(options.agentRegistered?.("deckhand")).toBe(true);
  expect(options.agentRegistered?.("guarded")).toBe(false);
  expect(options.isProtectedWorkspace?.("guarded")).toBe(true);
  expect(options.isProtectedWorkspace?.("deckhand")).toBe(false);
  // 組み込みに解決される名前だけが真 —— registry のエントリは偽(ADR 0228)
  expect(options.resolvesToBuiltIn?.("fugu")).toBe(true);
  expect(options.resolvesToBuiltIn?.("deckhand")).toBe(false);
  // 残りの registry 由来の口も、registry の中身をそのまま映していること
  // roster は組み込みを除き、候補は残して組み込みに解決される名前を別に添える(ADR 0235 決定1・3)
  expect(options.listAgents?.().map((agent) => agent.name)).toEqual(["deckhand"]);
  expect(options.registryCandidates?.()).toMatchObject({ assignees: ["deckhand", "fugu", "suzumedai", "human"], builtIns: ["fugu", "suzumedai"] });
  // assignee 未設定は defaultAgentName へ。registry の知らない名前は「profile 無し」に
  // 潰さず、agent 名の quarantine の入口が受ける解決失敗として投げる(ADR 0217 決定3)
  expect(options.resolveAuthority?.(null, "work")).toBeDefined();
  expect(() => options.resolveAuthority?.("nobody", "work")).toThrow(UnknownAgentError);
  // タスクの type が解決まで届いていること —— 組み込みは review だけを走らせる(ADR 0228 決定4)
  expect(options.resolveAuthority?.("fugu", "review")).toBeDefined();
  expect(() => options.resolveAuthority?.("fugu", "work")).toThrow(InvalidAgentDefinitionError);
  // ADR 0110 決定3: model は agent の宣言ではなく盤面の表から来る —— fixture の
  // agent は既定ティアを盤面に持たないので盤面既定の行になる(ADR 0410 決定2)。
  expect(options.taskExecutionCandidates({ assignee: "deckhand", interview_target_id: null } as any)).toMatchObject([
    { provider: "anthropic", model: "claude-sonnet-5-6" },
  ]);
  expect(callers?.openaiUsage).toBeTypeOf("function");
  expect(options.agentAdmin?.authorityProfiles?.()).toEqual(["standard"]);
  // registry ゲートで初めて立つ口
  expect(callers?.draftClient).toBeDefined();
  expect(options.workspaceAdmin).toBeDefined();
  // ADR 0082 決定1/2: 登録の門が着地先とその出所を見せる材料は一覧の口から来る。
  // 基点と出所は別々の口から合流するので、片方だけ配線しても型検査は黙る
  expect(options.workspaceAdmin?.list?.().workspacesBaseDir).toEqual({
    path: workspacesDir,
    source: workspacesDirSource,
  });
  expect(options.profileAdmin).toBeDefined();
  const swept = options.boardState?.listWorkspaces().map((ws) => ws.name);
  expect(swept?.sort()).toEqual(["derived", "guarded", "tidepool"]);
  // ADR 0024: workspace の pickup 時 fetch がこの名義で撃つ。落とすと private remote の
  // workspace が「認証が無い」理由で黙って quarantine に落ち続ける
  expect(options.githubAuth).toBe(githubAuth);
});

it("宣言 repo が registry と同じ workspace は flag が無くても保護と判定する(ADR 0377 決定5 / ADR 0381 決定1)", async () => {
  const path = await tempDir("registry-edit-workspace-");
  const workspace = await initWorkspaceCheckout(path, "registry-edit");
  const origin = "/srv/git/registry.git";
  const registryDir = await makeRegistry({ "workspaces.yaml": `${workspace.name}:\n  path: ${path}\n  repo: ${origin}\n` });
  git(registryDir, "remote", "add", "origin", origin);
  const board = { ...composition(), registryDir, workspaceName: workspace.name, defaultAgentName: "deckhand" };
  const options = await buildOptions(board);
  try {
    expect(options.isProtectedWorkspace?.(workspace.name)).toBe(true);
  } finally {
    options.db.close();
  }
});

it("組み込みを shadow している盤面では、その名前は roster にも候補にも普通の agent として現れる(ADR 0235 決定1 / ADR 0228 決定2)", async () => {
  const registryDir = await makeRegistry({ "agents/fugu.md": agentMd("anthropic") });
  const options = await buildOptions({ ...composition(), registryDir, workspaceName: "tidepool", defaultAgentName: "deckhand" });

  expect(options.listAgents?.().map((agent) => agent.name)).toEqual(["deckhand", "fugu"]);
  expect(options.registryCandidates?.()).toMatchObject({ assignees: ["deckhand", "fugu", "suzumedai", "human"], builtIns: ["suzumedai"] });
});

/** issue #1745: agent quarantine の解除検査の「registry に戻った」は pickup の解決に通ること。
 *  `agentRegistered` と同じ `(name) => …` の口が並ぶので、実 registry で別々の答えを要求する。 */
it("agentDefinitionFailure は pickup と同じ解決で定義の不成立を理由つきで返し、registry の commit を読み直す(#1745)", async () => {
  const brokenTier = (tier: string) =>
    `---\ndescription: d\nversion: "1"\nauthority: standard\nprovider: anthropic\n${tier}skills: []\n---\nbody\n`;
  const registryDir = await makeRegistry({
    "agents/broken.md": brokenTier("tier: nonexistent\n"),
    "agents/orphan.md": agentMd("anthropic").replace("authority: standard", "authority: missing"),
  });
  const options = await buildOptions({ ...composition(), registryDir, workspaceName: "tidepool", defaultAgentName: "deckhand" });
  const failure = options.agentDefinitionFailure!;

  expect(failure("broken")).toMatch(/^agent\.md has keys it does not accept: tier\./);
  expect(failure("orphan")).toBe('unknown authority profile "missing"');
  expect(failure("deckhand")).toBeUndefined();
  // 登録の門の口は意味を変えない —— 壊れた定義の agent もエントリはある
  expect(options.agentRegistered?.("broken")).toBe(true);
  // work として解決するので組み込みは不成立になる —— 解除検査が組み込みの判定を先に置く理由
  expect(failure("fugu")).toMatch(/runs only reviews, Interviews, memory repairs and routing repairs/);

  writeFileSync(join(registryDir, "agents/broken.md"), brokenTier(""));
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qam", "fix broken"], {
    cwd: registryDir,
  });
  expect(failure("broken")).toBeUndefined();
});

// issue #2694: schema に無いキーは門で止まるので、解除検査もそれが残る間は「戻った」に数えない。
it("agentDefinitionFailure は schema に無いキーが残る定義を戻ったに数えず、キーを消した commit で戻す(#2694)", async () => {
  const withExtra = (extra: string) => agentMd("anthropic").replace("skills: []\n", `skills: []\n${extra}`);
  const registryDir = await makeRegistry({ "agents/typo.md": withExtra("mcp_servers:\n") });
  const options = await buildOptions({ ...composition(), registryDir, workspaceName: "tidepool", defaultAgentName: "deckhand" });
  const failure = options.agentDefinitionFailure!;

  expect(failure("typo")).toMatch(/^agent\.md has keys it does not accept: mcp_servers\./);

  writeFileSync(join(registryDir, "agents/typo.md"), withExtra(""));
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qam", "fix typo"], {
    cwd: registryDir,
  });
  expect(failure("typo")).toBeUndefined();
});

// ADR 0099 決定2/5 / issue #463: このホストの worker をどの容器機構で封じるかは
// 合成 root が platform で選ぶ(`checkSandboxCapability` と同じ層)。実測した機構が
// 無い platform は黙って弱い回収へ落ちず、前提検査が不成立を返して pickup を止める
// —— この suite が macOS(未実測)でも Pi(cgroup v2)でも同じ主張になるよう、
// 「未実測の理由で止まるのは linux 以外のときだけ」という形で測る。
it("容器機構は platform で選ばれ、実測が無いホストでは fail-closed になる(#463)", async () => {
  const capability = (await buildOptions(composition())).containerRuntime.preflight();

  const unmeasured =
    capability.available === false && capability.reason.includes("passes the container contract");
  expect(unmeasured).toBe(platform !== "linux");
});

it("既定 agent が組み込みに解決される盤面は起動しない —— 既定 agent は work を走らせる(ADR 0228 決定1)", async () => {
  const registryDir = await makeRegistry();
  const board = { ...composition(), registryDir, workspaceName: "tidepool", defaultAgentName: "fugu" };

  await expect(bootTidepool({ workerAdapter: buildWorkerFactory(board) })).rejects.toThrow(
    "agent fugu: the built-in agent runs only reviews, Interviews, memory repairs and routing repairs",
  );
});

// ADR 0377 決定8 (spec #3273 pin E3): registry の fetch・push・`update-ref` は、どの workspace の基準にも予告しない —— registry
// clone を名指す entry が手で足されて基準の行を持っていても、合成 root の registry の書き込みはその行に畳まれない。観測は受理の
// 「基準へ戻す」の読み手(`restoreBaseline`)で、基準に残った書く前の値へ戻し、書かれた値を外した値として返す
const AGENT_INPUT: CreateAgentInput = { name: "tako", authority: "standard", provider: "anthropic", skills: ["*"], description: "General agent", systemPrompt: "You are Tako." };

it("registry の fetch と push は、registry clone を名指す entry の基準に予告しない", async () => {
  const { registryDir, publish } = await makeRemoteBackedRegistry();
  const repo = git(registryDir, "remote", "get-url", "origin");
  publish("workspaces.yaml", `registry:\n  path: ${registryDir}\n  repo: ${repo}\n`, "name the registry clone by hand");
  git(registryDir, "fetch", "--quiet", "origin");
  git(registryDir, "merge", "--quiet", "--ff-only", "origin/main");
  const db = openDb(":memory:");
  const entry = { name: "registry", path: registryDir, repo };
  await leaveBaseline(db, entry);
  publish("notes.md", "merged on GitHub\n", "merged while the board was down");

  const options = await buildServerOptions({ ...composition(), registryDir, registryMode: "remote-backed", workspaceName: "registry", defaultAgentName: "deckhand" }, db);
  publish("more.md", "merged again\n", "merged before the reachability check");
  expect(await options.registryAvailability!()).toEqual({ available: true });
  await options.agentAdmin!.create!(AGENT_INPUT);

  expect(git(registryDir, "show", "origin/main:agents/tako.md")).toContain("You are Tako.");
  const written = git(registryDir, "rev-parse", "refs/remotes/origin/main");
  expect(restoreBaseline(db, entry, new Date(), new Set())).toEqual([{ ref: "refs/remotes/origin/main", sha: written }]);
  db.close();
});

it("purely-local な registry の update-ref は、registry clone を名指す entry の基準に予告しない", async () => {
  const registryDir = await makeRegistry();
  writeFileSync(join(registryDir, "workspaces.yaml"), `registry:\n  path: ${registryDir}\n`);
  git(registryDir, "commit", "--quiet", "-am", "name the registry clone by hand");
  const db = openDb(":memory:");
  const entry = { name: "registry", path: registryDir };
  await leaveBaseline(db, entry);

  const options = await buildServerOptions({ ...composition(), registryDir, workspaceName: "registry", defaultAgentName: "deckhand" }, db);
  await options.agentAdmin!.create!(AGENT_INPUT);

  expect(git(registryDir, "show", "main:agents/tako.md")).toContain("You are Tako.");
  const written = git(registryDir, "rev-parse", "refs/heads/main");
  expect(restoreBaseline(db, entry, new Date())).toEqual([{ ref: "refs/heads/main", sha: written }]);
  db.close();
});

it("合成 root の resolver は引けない名前に読んだ registry を運び、B9 の文が削除の扉の commit を名指す(ADR 0401 決定5)", async () => {
  const reef = await makeWorkspace("reef");
  const other = await makeWorkspace("other");
  const registryDir = await makeRegistry({ "workspaces.yaml": `reef:\n  path: ${reef.path}\nother:\n  path: ${other.path}\n` });
  const deletion = commitWorkspaceDeletion(registryDir, "reef");
  // 盤面の db は boot が開くので、合成 root の resolver は boot の後に組んで差し込む
  let resolve: BootOptions["resolveWorkspace"];
  const t = await bootTidepool({ workspace: other, resolveWorkspace: (name) => resolve!(name) });
  try {
    resolve = (await buildServerOptions({ ...composition(), registryDir, workspaceName: "other", workspacesDir: await tempDir("server-options-b9-") }, t.db)).resolveWorkspace;
    await leaveBaseline(t.db, reef);

    queueWork(t, "first capture of other", "other");
    await t.clock.advance(HOUR);

    await vi.waitFor(async () => expect(await servedQuarantineQuestion(t, "workspace", "reef")).toBeDefined());
    expect((await servedQuarantineQuestion(t, "workspace", "reef")).purpose).toContain(`registry commit ${deletion} removed the entry`);
  } finally {
    await t.stop();
  }
});
