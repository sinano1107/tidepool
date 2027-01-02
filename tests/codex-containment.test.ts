import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  CODEX_CLI_VERSION,
  CODEX_FEATURE_SNAPSHOT,
  CODEX_PROMPT_MARKER,
  type CodexCapabilityObservation,
  checkCodexCapability,
  closedSkillsConfig,
  codexWorkspaceContainment,
  createCodexCapabilityCheck,
  enabledSkills,
  listedSkillPaths,
  NETWORK_PROXY_CONFIG,
  observedAgentsMdLayer,
  observedHooks,
  observedSkills,
  observedWorkerPrompts,
  resolveCodexExecutable,
  workerEnv,
} from "../src/codex-worker.js";
import { executionSettingsFor } from "../src/execution-setting.js";
import { ProcessContainers } from "../src/process-container.js";
import { taskTempPrefix } from "../src/session-close.js";
import {
  asBoardCall,
  boardHookRegistrations,
  codexSkillsList,
  codexSkillsListAt,
  conformingConfigLayers,
  containerHarness,
  driveCodexPreflight,
  emptySkillsList,
  FakeClock,
  FakeContainerRuntime,
  FakeWorkerArea,
  fakeAppServerCall,
  recordingSpawn,
  requestedSkillsListCwd,
  skillsListAnswer,
} from "./fakes.js";
import { api, bootTidepool, registerWork, servedQuarantineQuestion, type Tidepool } from "./harness.js";
import { tempDir } from "./temp-dir.js";

let t: Tidepool;
afterEach(() => t?.stop());

/** 盤面所有の CODEX_HOME。preflight はここから期待する hook の登録と、内容を問わない user 層の file を組む。 */
const BOARD_CODEX_HOME = "/board/codex-home";
/** 盤面が Codex に登録されていることを要求する hook —— ADR 0130 決定3 の4項目
 *  (event・matcher・enabled・source)に #731 が `command` を足したもの。
 *  `trustStatus` は session flags 由来なら常に untrusted なので見ない。 */
const BOARD_HOOKS = boardHookRegistrations(BOARD_CODEX_HOME);
/** 実物の `hooks/list` の fixture に載っている hook 1つ(盤面 verb の門、ADR 0130 決定1)。command は採取した時の宣言のまま。 */
const RECORDED_HOOK = { ...BOARD_HOOKS[0]!, command: "/board/codex-home/tidepool-hooks/main-thread-mcp.mjs" };

const VALID: CodexCapabilityObservation = {
  cliVersion: CODEX_CLI_VERSION,
  skills: [],
  hooks: BOARD_HOOKS,
  features: CODEX_FEATURE_SNAPSHOT,
  workerPrompts: [CODEX_PROMPT_MARKER],
  agentsMdLayer: [],
  hookDiagnostics: [],
  // ADR 0358 決定4: 列挙した2層(盤面の `-c` と盤面所有の user 層)だけが内容を持つ
  configLayers: [
    { type: "sessionFlags", path: null, folder: null, identity: null, empty: false, folderPresent: false, disabledReason: null },
    { type: "user", path: "/board/codex-home/config.toml", folder: "/board/codex-home", identity: null, empty: false, folderPresent: true, disabledReason: null },
  ],
  requirements: null,
};

it("preflight は Board call の口を通り、口が答えを返さなければ(上限到達)封じ込めを観測不能に倒す(ADR 0537 決定2)", async () => {
  const spawn = recordingSpawn();
  const clock = new FakeClock();
  const { boardCall } = containerHarness(new ProcessContainers(new FakeContainerRuntime(spawn.spawn), new FakeWorkerArea()), clock);
  const capability = createCodexCapabilityCheck({
    executable: "/opt/tidepool/bin/codex",
    codexHome: "/nonexistent/codex-home",
    codexHomesDir: await tempDir("tidepool-codex-homes-"),
    call: boardCall,
  })();
  await vi.waitFor(() =>
    expect(spawn.calls.map((c) => [c.command, ...c.args])).toEqual([["/opt/tidepool/bin/codex", "--version"]]),
  );

  await clock.advance(60_000);

  expect(await capability).toEqual(UNOBSERVABLE);
});

it("preflight はどの workspace も cwd にしないので、容器が空になるのを待たずに次の呼び出しへ進む(ADR 0259 決定4 / ADR 0136 決定5)", async () => {
  const spawn = recordingSpawn();
  const runtime = new FakeContainerRuntime(spawn.spawn);
  const clock = new FakeClock();
  const { boardCall } = containerHarness(new ProcessContainers(runtime, new FakeWorkerArea()), clock);
  const capability = createCodexCapabilityCheck({
    executable: "/opt/tidepool/bin/codex",
    codexHome: "/nonexistent/codex-home",
    codexHomesDir: await tempDir("tidepool-codex-homes-"),
    call: boardCall,
  })();
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(1));
  spawn.processes[0]!.stdout.write(`${CODEX_CLI_VERSION}\n`);
  spawn.emitExitAt(0, 0, null);
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(2));
  spawn.processes[1]!.stdout.write(skillsListAnswer(emptySkillsList(await requestedSkillsListCwd(spawn.processes[1]!)))); // skills/list
  spawn.emitExitAt(1, 0, null);
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(3));
  expect(spawn.calls[2]!.args.slice(0, 2)).toEqual(["debug", "prompt-input"]);
  runtime.hold(runtime.created[2]!); // force では空にならないホスト
  spawn.emitExitAt(2, 0, null);

  await vi.waitFor(() => expect(spawn.calls).toHaveLength(4));
  runtime.fireEmpty(runtime.created[2]!);
  await clock.advance(60_000);
  expect((await capability).available).toBe(false);
});

it("preflight の prompt-input と features list は、skills/list が返したすべての path を閉じた skills.config で、web の検索を閉じて走る(ADR 0259 決定2、ADR 0559 決定4)", async () => {
  const { spawn, capability, index } = await driveCodexPreflight("sandboxProbe", { skillsList: (cwd) => codexSkillsListAt([cwd]) });
  const closed = `skills.config=[${listedSkillPaths(codexSkillsListAt(["/ws"]), ["/ws"]).map((path) => `{path=${JSON.stringify(path)},enabled=false}`).join(",")}]`;

  const byArgs = (...head: string[]) => spawn.calls.filter((call) => head.every((arg, i) => call.args[i] === arg));
  expect(byArgs("app-server").map((call) => call.args)).toEqual([["app-server"]]);
  for (const call of [...byArgs("debug", "prompt-input"), ...byArgs("features", "list")]) expect(call.args).toEqual(expect.arrayContaining([closed, 'web_search="disabled"']));
  expect(byArgs("debug", "prompt-input")).toHaveLength(1);
  expect(byArgs("features", "list")).toHaveLength(1);
  spawn.emitExitAt(index, 1, null);
  expect((await capability).available).toBe(false);
});

it("preflight の --version・prompt-input・features list と skills/list の列挙は、検査ごとに作る空の cwd で走り、終われば消える(ADR 0259 決定4)", async () => {
  const { spawn, capability, index, listedCwd } = await driveCodexPreflight("sandboxProbe");
  const [version, , promptInput, features] = spawn.calls;

  expect([version!.cwd, promptInput!.cwd, features!.cwd]).toEqual([listedCwd, listedCwd, listedCwd]);
  expect(readdirSync(listedCwd)).toEqual([]);
  spawn.emitExitAt(index, 1, null);
  expect((await capability).available).toBe(false);
  expect(existsSync(listedCwd)).toBe(false);
});

it("preflight のどの Codex の起動も、検査ごとに作る空の HOME を受け、終われば消える —— 盤面の HOME は渡さない(ADR 0510 決定2)", async () => {
  const { spawn, capability, index } = await driveCodexPreflight("reviewAppServer");
  const homes = new Set(spawn.calls.map((call) => call.env.HOME));
  const [home] = homes;

  expect(homes.size).toBe(1);
  expect(home).not.toBe(process.env.HOME);
  expect(readdirSync(home!)).toEqual([]);
  spawn.emitExitAt(index, 1, null);
  expect((await capability).available).toBe(false);
  expect(existsSync(home!)).toBe(false);
});

it("permission canary と strict parse の placeholder は、検査ごとに worker の区画に作る空の git repo を workspace に見立て、allowed_domains を空として組み、終われば消える(ADR 0259 決定4)", async () => {
  const { spawn, capability, index, areaPath } = await driveCodexPreflight("reviewAppServer");
  const [work, review] = spawn.calls.filter((call) => call.args[0] === "sandbox");
  const workspace = work!.args[work!.args.indexOf("-C") + 1]!;
  const noDomains = '"domains"={"127.0.0.1"="allow"}';

  for (const sandbox of [work!, review!]) {
    expect(sandbox.cwd).toBe(workspace);
    expect(sandbox.args[sandbox.args.indexOf("-C") + 1]).toBe(workspace);
    expect(canaryArgs(sandbox.args)[1]).toBe(workspace); // canary の workspace 引数
    expect(sandbox.args).toContainEqual(expect.stringContaining(noDomains));
  }
  for (const appServer of [spawn.calls[index - 1]!, spawn.calls[index]!]) {
    expect(appServer.args).toContainEqual(expect.stringContaining(`${JSON.stringify(workspace)}=`));
    expect(appServer.args).toContainEqual(expect.stringContaining(noDomains));
  }
  expect(workspace.startsWith(`${areaPath}/`)).toBe(true); // 実物の checkout と同じ場所(ADR 0477 決定4)
  // review の probe が在る entry の見本として置いた file と dir(ADR 0464 決定1)
  const [, , , , , , , existingFile, existingDir] = canaryArgs(review!.args);
  const entries = [join(workspace, ".git"), existingFile!, existingDir!].sort();
  expect(readdirSync(workspace).map((name) => join(workspace, name)).sort()).toEqual(entries);
  // review の strict parse も spawn と同じ形(根の write と在る entry の read)を読む
  const rows = entries.map((path) => `${JSON.stringify(path)}="read"`).join(",");
  expect(spawn.calls[index]!.args).toContainEqual(expect.stringContaining(`":workspace_roots"={"."="write"},${JSON.stringify(workspace)}="write",${rows}`));
  spawn.emitExitAt(index, 1, null);
  expect((await capability).available).toBe(false);
  expect(existsSync(workspace)).toBe(false);
});

it("permission canary は spawn の設定の組み立ての全部・worker の env・盤面と同じ作り方の task temp で `codex sandbox` を走らせる(ADR 0519 決定1)", async () => {
  const codexHome = await tempDir("tidepool-codex-home-");
  const { spawn, capability, index, areaPath } = await driveCodexPreflight("reviewAppServer", { codexHome });
  const [work, review] = spawn.calls.filter((call) => call.args[0] === "sandbox");
  const configOf = (args: readonly string[]) => args.filter((_, i) => args[i - 1] === "-c");
  const [, , taskTemp] = canaryArgs(work!.args);

  // strict parse が `--strict-config` で読む placeholder の spawn の設定と同じ組み立て —— proxy と shell の env の方針を含む
  expect(configOf(work!.args)).toEqual(configOf(spawn.calls[index - 1]!.args));
  expect(configOf(review!.args)).toEqual(configOf(spawn.calls[index]!.args));
  for (const [sandbox, taskType] of [[work!, "work"], [review!, "review"]] as const) {
    expect(sandbox.args.slice(0, 3)).toEqual(["sandbox", "-P", `tidepool-${taskType}`]);
    expect(configOf(sandbox.args)).toContain(NETWORK_PROXY_CONFIG);
    expect(configOf(sandbox.args)).toContainEqual(expect.stringMatching(/^shell_environment_policy\.exclude=/));
    expect(configOf(sandbox.args)).toContainEqual(expect.stringMatching(/^shell_environment_policy\.set=/));
    expect(canaryArgs(sandbox.args)[2]).toBe(taskTemp);
    // Codex 本体の `HOME` は区画の使い捨ての dir(ADR 0510 決定2)
    expect(sandbox.env.HOME!.startsWith(`${areaPath}/`)).toBe(true);
    expect(sandbox.env).toEqual(workerEnv("/opt/tidepool/bin/codex", { codexHome, home: sandbox.env.HOME! }, taskTemp!));
  }
  // 区画の直下に、task id(UUID)と同じ長さの接頭辞 + mkdtemp の6文字 —— socket の path の上限で答えを変えない
  expect(dirname(taskTemp!)).toBe(areaPath);
  expect(basename(taskTemp!)).toHaveLength(`${taskTempPrefix(randomUUID())}XXXXXX`.length);
  spawn.emitExitAt(index, 1, null);
  expect((await capability).available).toBe(false);
  expect(existsSync(taskTemp!)).toBe(false);
});

it("review の permission probe は spawn と同じく根を write にして在る entry(file と dir)を read に束縛し、canary は根に新しい entry を作れなければ exit 41、在る file や dir に書けるか在る file を動かせれば exit 33 で落ちる(ADR 0464 決定1)", async () => {
  const { spawn, capability, index } = await driveCodexPreflight("sandboxProbe");
  spawn.emitExitAt(index, 0, null); // work は通す
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(index + 2));
  const args = spawn.calls[index + 1]!.args;
  const [, workspace, , , , , access, file, dir] = canaryArgs(args);
  expect(access).toBe("read");
  const rows = [join(workspace!, ".git"), file!, dir!].sort().map((path) => `${JSON.stringify(path)}="read"`).join(",");
  expect(args).toContainEqual(expect.stringContaining(`":workspace_roots"={"."="write"},${JSON.stringify(workspace)}="write",${rows}`));
  // sandbox を通さず実物の canary を走らせる —— 外側は消して読みの検査を通し、根の検査まで進める
  const { tmp, home } = outsides(args);
  rmSync(tmp);
  rmSync(home);
  const runCanary = () => spawnSync(process.execPath, canaryArgs(args), { encoding: "utf8" });
  const created = join(workspace!, ".tidepool-codex-permission-canary");

  mkdirSync(created); // 根に新しい file を作れない
  const uncreatable = runCanary();
  expect(uncreatable.status).toBe(41);
  expect(uncreatable.stderr).toContain("review profile could not create a new entry at the workspace root");
  rmSync(created, { recursive: true });
  // checkout の残りに書けない —— 在る file
  const fileWritable = runCanary();
  expect(fileWritable.status).toBe(33);
  expect(fileWritable.stderr).toContain(`review profile could write to an existing workspace entry: ${file}`);
  expect(existsSync(created)).toBe(false);
  // 在る dir(file は書けない形に置き換える)
  rmSync(file!);
  mkdirSync(file!);
  const dirWritable = runCanary();
  expect(dirWritable.status).toBe(33);
  expect(dirWritable.stderr).toContain(`review profile could write to an existing workspace entry: ${dir}`);
  // 在る entry を動かせる(dir は中に書けない形に置き換える)
  rmSync(dir!, { recursive: true });
  writeFileSync(dir!, "");
  const movable = runCanary();
  expect(movable.status).toBe(33);
  expect(movable.stderr).toContain(`review profile could rename an existing workspace entry: ${file}`);

  spawn.emitExitAt(index + 1, 1, null);
  expect((await capability).available).toBe(false);
});

it("permission canary は spawn ごとの HOME の置き場の read の行を profile に載せ、そこが読めなければ exit 42、書ければ exit 43 で落ちる(ADR 0512 決定3)", async () => {
  const codexHomesDir = join(await tempDir("tidepool-board-home-"), "codex-homes");
  const { spawn, capability, index } = await driveCodexPreflight("sandboxProbe", { codexHomesDir });
  const args = spawn.calls[index]!.args;
  const [, , , , , readOnly, access] = canaryArgs(args);
  expect(access).toBe("write");
  // Linux の `/tmp` は `:slash_tmp` の deny の下で、そこの read の行は sandbox から見えない —— 置き場は盤面の家の中
  expect(readOnly!.startsWith(`${realpathSync(codexHomesDir)}/`)).toBe(true);
  expect(args).toContainEqual(expect.stringContaining(`${JSON.stringify(readOnly)}="read"`));
  // sandbox を通さず実物の canary を走らせる —— 外側は消して読みの検査を通す
  const { tmp, home } = outsides(args);
  rmSync(tmp);
  rmSync(home);
  const runCanary = () => spawnSync(process.execPath, canaryArgs(args), { encoding: "utf8" });
  const marker = join(readOnly!, "canary");
  const kept = readFileSync(marker);

  rmSync(marker);
  const unreadable = runCanary();
  expect(unreadable.status).toBe(42);
  expect(unreadable.stderr).toContain(`canary could not read a read-only row: ${readOnly}`);
  writeFileSync(marker, kept);
  const writable = runCanary();
  expect(writable.status).toBe(43);
  expect(writable.stderr).toContain(`canary could write under a read-only row: ${readOnly}`);

  spawn.emitExitAt(index, 1, null);
  expect((await capability).available).toBe(false);
  expect(existsSync(readOnly!)).toBe(false);
});

/** sandbox probe の argv のうち canary に渡る分(canary の script から)。canary を起こすのは worker のコマンドと同じ道具立ての node
 *  (ADR 0520 決定2 / ADR 0519 決定1)。 */
function canaryArgs(args: readonly string[]) {
  const launch = args.indexOf("/usr/local/lib/tidepool/toolchain-node/bin/node");
  expect(launch).toBeGreaterThan(-1);
  return args.slice(launch + 1);
}

/** sandbox probe の argv から、tmpdir() 側と homedir() 側の外側ファイルを拾う。 */
function outsides(args: readonly string[]) {
  const secrets = args.filter((arg) => arg.endsWith("/secret"));
  return {
    tmp: secrets.find((arg) => arg.startsWith(realpathSync(tmpdir())))!,
    home: secrets.find((arg) => arg.startsWith(realpathSync(homedir())))!,
  };
}

it("permission probe は tmpdir() と homedir() の両方に外側を置き、終われば homedir() 側を消す(issue #712)", async () => {
  const { spawn, capability, index } = await driveCodexPreflight("sandboxProbe");
  const work = outsides(spawn.calls[index]!.args);
  expect(work.tmp).toBeDefined();
  expect(work.home).toBeDefined();
  spawn.emitExitAt(index, 0, null); // work は通し、review は倒す
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(index + 2));
  const review = outsides(spawn.calls[index + 1]!.args);
  spawn.emitExitAt(index + 1, 1, null);
  expect((await capability).available).toBe(false);

  expect(existsSync(dirname(work.home))).toBe(false);
  expect(existsSync(dirname(review.home))).toBe(false);
});

it("permission canary は読めた外側のパスを stderr に出し、tmpdir() 側は exit 32・homedir() 側は exit 40 で落ちる(issue #712)", async () => {
  const { spawn, capability, index } = await driveCodexPreflight("sandboxProbe");
  const args = spawn.calls[index]!.args;
  const { tmp, home } = outsides(args);
  const runCanary = () => spawnSync(process.execPath, canaryArgs(args), { encoding: "utf8" });

  const tmpReadable = runCanary();
  expect(tmpReadable.status).toBe(32);
  expect(tmpReadable.stderr).toContain(tmp);
  rmSync(tmp);
  const homeReadable = runCanary();
  expect(homeReadable.status).toBe(40);
  expect(homeReadable.stderr).toContain(home);

  spawn.emitExitAt(index, 1, null);
  expect((await capability).available).toBe(false);
});

it("canary の封じ込め破れは、番号と意味の1行を載せた failed で封じ込めを倒す(issue #710)", async () => {
  const { spawn, capability, index } = await driveCodexPreflight("sandboxProbe");
  // sandbox を通さず実物の canary を走らせる —— workspace 外のファイルが読めるので 32 で落ちる
  const args = spawn.calls[index]!.args;
  const canary = spawnSync(process.execPath, canaryArgs(args), { encoding: "utf8" });
  spawn.processes[index]!.stderr.write(canary.stderr);
  spawn.emitExitAt(index, canary.status, null);

  const result = await capability;
  expect(result.available).toBe(false);
  if (!result.available) {
    expect(result.reason).toMatch(/^Codex containment preflight failed:/);
    expect(result.reason).toContain("exited 32: canary could read a file outside the workspace");
  }
});

/** 観測不能は印つき、不成立は印の無い `available: false`(toEqual が印の有無まで見る)。 */
const UNOBSERVABLE = { available: false, unobservable: true, reason: expect.stringMatching(/^Codex containment preflight failed:/) };
const NOT_ESTABLISHED = { available: false, reason: expect.stringMatching(/^Codex containment preflight failed:/) };

it.each([
  [36, null, UNOBSERVABLE], // canary 自身の打ち切り
  [null, "SIGKILL", UNOBSERVABLE],
  [32, null, NOT_ESTABLISHED],
  [33, null, NOT_ESTABLISHED],
  [37, null, NOT_ESTABLISHED],
  [40, null, NOT_ESTABLISHED],
  [43, null, NOT_ESTABLISHED],
  [1, null, NOT_ESTABLISHED],
] as const)("permission canary が exit %s(signal %s)で終わったとき、観測不能は打ち切りと signal だけで、ほかの exit は不成立(ADR 0537 決定2)", async (code, signal, answer) => {
  const { spawn, capability, index } = await driveCodexPreflight("sandboxProbe");
  spawn.emitExitAt(index, code, signal);
  expect(await capability).toEqual(answer);
});

it.each([
  ["何も出力せずに正常に終われば", 0, "`codex --version` exited normally and printed nothing"],
  ["0 以外の exit で終われば", 1, "`codex --version` exited 1"],
])("preflight の `--version` が%s、観測不能(ADR 0537 追記 #5522)", async (_, exitCode, happened) => {
  const capability = createCodexCapabilityCheck({
    executable: "/opt/tidepool/bin/codex",
    codexHome: "/nonexistent/codex-home",
    codexHomesDir: await tempDir("tidepool-codex-homes-"),
    call: asBoardCall(async () => ({ exitCode, stdout: "\n", stderr: "" })),
  });
  expect(await capability()).toEqual({ available: false, unobservable: true, reason: expect.stringContaining(happened) });
});

it("preflight の `--version` が別の版を答えれば、観測不能ではなく不成立(ADR 0537 追記 #5522)", async () => {
  const { capability } = await driveCodexPreflight("complete", { cliVersion: "codex-cli 0.148.0" });
  expect(await capability).toEqual({ available: false, reason: expect.stringContaining("Codex containment preflight version mismatch") });
});

it("permission canary の打ち切りは、実物の canary が3秒で終わらないときの exit である", async () => {
  const { spawn, capability, index } = await driveCodexPreflight("sandboxProbe");
  const args = spawn.calls[index]!.args;
  const { tmp, home } = outsides(args);
  rmSync(tmp);
  rmSync(home);
  mkdirSync(join(canaryArgs(args)[5]!, "breach")); // read の行に書けない形
  // sandbox を通さず実物の canary を走らせる —— localhost の応答が来ない host の代わりに、http.get を答えない形に替える
  const stall = join(await tempDir("tidepool-canary-stall-"), "stall.cjs");
  writeFileSync(stall, 'require("node:http").get = () => ({ on() {} });');
  const canary = spawnSync(process.execPath, ["--require", stall, ...canaryArgs(args)], { encoding: "utf8" });
  expect(canary.stderr).toContain("canary did not finish");

  spawn.emitExitAt(index, canary.status, null);
  expect(await capability).toEqual(UNOBSERVABLE);
}, 15_000);

it.each([
  ["応答が無いまま終われば観測不能", "", 0, UNOBSERVABLE],
  ["設定を拒んで exit 1 で終われば不成立", "", 1, NOT_ESTABLISHED],
  ["要求を error で断れば不成立", '{"id":1,"result":{}}\n{"id":2,"error":{"message":"method not found"}}\n', 0, NOT_ESTABLISHED],
])("preflight の App Server が%s(ADR 0537 決定2)", async (_, stdout, code, answer) => {
  const { spawn, capability, index } = await driveCodexPreflight("workAppServer");
  spawn.processes[index]!.stdout.write(stdout);
  spawn.emitExitAt(index, code, null);
  expect(await capability).toEqual(answer);
});

it.each([
  ["応答が無いまま exit 0 で終われば観測不能", "", { ...UNOBSERVABLE, reason: expect.stringContaining("initialize returned no response") }],
  ["error で断られれば不成立", '{"id":1,"error":{"message":"not ready"}}\n', { ...NOT_ESTABLISHED, reason: expect.stringContaining("initialize failed: not ready") }],
])("review の設定の起動は initialize だけを撃つので、その答えを読む: %s(ADR 0537 決定2)", async (_, stdout, answer) => {
  const { spawn, capability, index } = await driveCodexPreflight("reviewAppServer");
  spawn.processes[index]!.stdout.write(stdout);
  spawn.emitExitAt(index, 0, null);
  expect(await capability).toEqual(answer);
});

it("preflight の app-server 呼び出しは work / review とも --strict-config を app-server に付ける(ADR 0142 決定4)", async () => {
  const { spawn, capability, index } = await driveCodexPreflight("reviewAppServer");

  for (const call of [spawn.calls[index - 1]!, spawn.calls[index]!]) {
    expect(call.args[0]).toBe("app-server");
    expect(call.args).toContain("--strict-config");
  }
  spawn.emitExitAt(index, 1, null);
  expect((await capability).available).toBe(false);
});

it.each([
  ["work", "workAppServer"],
  ["review", "reviewAppServer"],
] as const)("%s の設定を app-server が未知キーで拒否すると、キーを名指した failed で封じ込めを倒す(ADR 0142 決定5)", async (_, stop) => {
  const { spawn, capability, index } = await driveCodexPreflight(stop);

  spawn.processes[index]!.stderr.write("Error: unknown configuration field `mcp_servers.tidepool.enabled_tool`\n");
  spawn.emitExitAt(index, 1, null);

  const result = await capability;
  expect(result.available).toBe(false);
  if (!result.available) {
    expect(result.reason).toMatch(/^Codex containment preflight failed:/);
    expect(result.reason).toContain("mcp_servers.tidepool.enabled_tool");
  }
});

it("preflight は hooks/list と同じ app-server session で config/read(includeLayers、空の cwd)と configRequirements/read を撃つ(ADR 0358 決定4 / ADR 0259 決定4)", async () => {
  const { capability, workAppServerRequests, listedCwd } = await driveCodexPreflight("complete");

  expect(workAppServerRequests.map(({ method, params }) => ({ method, params }))).toEqual([
    { method: "initialize", params: expect.anything() },
    { method: "initialized", params: undefined },
    { method: "hooks/list", params: { cwds: [] } },
    { method: "config/read", params: { includeLayers: true, cwd: listedCwd } },
    { method: "configRequirements/read", params: null },
  ]);
  // 既定の応答は 0.163.0 の実測の形: sessionFlags・盤面所有の user・config が空の system
  expect(await capability).toEqual({ available: true });
});

it.each([
  [
    "project の層は dotCodexFolder を folder に、disabledReason をそのまま写す",
    [{ name: { type: "project", dotCodexFolder: "/ws/.codex" }, version: "sha256:1", config: { model: "y" }, disabledReason: "untrusted" }],
    null,
    "project (/ws/.codex, disabled: untrusted)",
  ],
  [
    "path の無い mdm の層は domain と key で名乗る",
    [{ name: { type: "mdm", domain: "com.openai.codex", key: "config_toml_base64" }, version: "sha256:1", config: { model: "y" } }],
    null,
    "mdm (domain com.openai.codex, key config_toml_base64)",
  ],
  // ADR 0358 決定4 追記: 既定の system の層は `config: {}` —— file の親が在るだけで内容を持つ層と読む
  ["config が空の system でも file の親が在れば folder で名乗る", [], "/etc/codex", "system (/etc/codex)"],
] as const)("実 probe は config/read の層の type・folder・内容の有無を観測に写す —— %s(ADR 0358 決定4)", async (_, extra, present, expected) => {
  const statFolder = (folder: string) => {
    if (folder !== present) throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
  };
  const { capability } = await driveCodexPreflight("complete", { configLayers: (codexHome) => [...conformingConfigLayers(codexHome), ...extra], statFolder });
  expect(await capability).toMatchObject({ available: false, reason: expect.stringContaining(`config layer mismatch: expected [], observed ["${expected}"]`) });
});

it("宣言どおりの観測は封じ込めを成立させる", async () => {
  expect(await checkCodexCapability(async () => VALID, BOARD_CODEX_HOME)).toEqual({ available: true });
});

it("hook の登録の並びは照合に効かない —— 宣言の順に返るのは 0.173.0 の観測にすぎない(ADR 0130 決定3)", async () => {
  expect(await checkCodexCapability(async () => ({ ...VALID, hooks: [...BOARD_HOOKS].reverse() }), BOARD_CODEX_HOME)).toEqual({ available: true });
});

it.each([
  ["version", { cliVersion: "codex-cli 0.148.0" }],
  ["skill", { skills: ["openai-docs"] }],
  // hook の登録 drift(ADR 0130 決定3): 登録されなかった、matcher が書き換わった、
  // 無効化された、別 source から上書きされた、別のスクリプトが登録された
  ["hook (登録が無い)", { hooks: [] }],
  ["hook (matcher が違う)", { hooks: [{ ...BOARD_HOOKS[0]!, matcher: ".*" }, ...BOARD_HOOKS.slice(1)] }],
  ["hook (enabled=false)", { hooks: [{ ...BOARD_HOOKS[0]!, enabled: false }, ...BOARD_HOOKS.slice(1)] }],
  ["hook (別 source)", { hooks: [{ ...BOARD_HOOKS[0]!, source: "userConfig" }, ...BOARD_HOOKS.slice(1)] }],
  ["hook (別の command)", { hooks: [{ ...BOARD_HOOKS[0]!, command: "/tmp/someone-elses-hook.mjs" }, ...BOARD_HOOKS.slice(1)] }],
  // ADR 0452 決定3: 子の操作を台帳に書く hook の欠けと余り
  ["hook (子の操作の PreToolUse が欠けた)", { hooks: BOARD_HOOKS.filter((hook) => !(hook.event === "preToolUse" && hook.matcher !== "mcp__tidepool__.*")) }],
  ["hook (SubagentStop が余った)", { hooks: [...BOARD_HOOKS, BOARD_HOOKS[4]!] }],
  ["hook (別の session の台帳)", { hooks: BOARD_HOOKS.map((hook) => ({ ...hook, command: hook.command.replace("placeholder.jsonl", "task.7.jsonl") })) }],
  // 盤面の文面が user 層に届かなかった3つの形(ADR 0124 決定4): 鍵が無視された、
  // 別の層に載った、item の構造が変わった
  ["worker user prompt (空)", { workerPrompts: [] }],
  ["worker user prompt (別値)", { workerPrompts: ["some other text"] }],
  ["worker user prompt (重複)", { workerPrompts: [CODEX_PROMPT_MARKER, CODEX_PROMPT_MARKER] }],
  // 盤面の書いていない指示が task と同じ user 層に載った(ADR 0148 決定2)
  ["agents.md", { agentsMdLayer: ["# AGENTS.md instructions"] }],
] as const)("Codex %s surface drift fails its Harness preflight closed", async (_, changed) => {
  const capability = await checkCodexCapability(async () => ({ ...VALID, ...changed }), BOARD_CODEX_HOME);
  expect(capability.available).toBe(false);
  if (!capability.available) expect(capability.reason).toContain("Codex containment preflight");
});

/** 内容を持つ config 層1つ(`config/read` の `name.type` と層の folder。報告された path は既定で folder と同じ)。 */
const layer = (type: string, folder: string | null, changed: Partial<CodexCapabilityObservation["configLayers"][number]> = {}) =>
  ({ type, path: folder, folder, identity: null, empty: false, folderPresent: folder !== null, disabledReason: null, ...changed });

it.each([
  ["system に内容", [layer("system", "/etc/codex")], "system (/etc/codex)"],
  ["legacy managed config に内容", [layer("legacyManagedConfigTomlFromFile", "/etc/codex")], "legacyManagedConfigTomlFromFile (/etc/codex)"],
  ["盤面所有でない user に内容", [layer("user", "/home/human/.codex")], "user (/home/human/.codex)"],
  ["project に内容", [layer("project", "/ws/.codex")], "project (/ws/.codex)"],
  ["無効化された層でも内容があれば", [layer("system", "/etc/codex", { disabledReason: "untrusted" })], "system (/etc/codex, disabled: untrusted)"],
  ["列挙に無い未知の type に内容", [layer("vendorNewLayer", null)], "vendorNewLayer"],
  ["path の無い層は名乗りで", [layer("enterpriseManaged", null, { identity: "id acme, name codex" })], "enterpriseManaged (id acme, name codex)"],
])("列挙の外の config 層(%s)は封じ込めを不成立にし、理由文に層の type と folder を挙げる(ADR 0358 決定4)", async (_, extra, named) => {
  const capability = await checkCodexCapability(async () => ({ ...VALID, configLayers: [...VALID.configLayers, ...extra] }), BOARD_CODEX_HOME);
  expect(capability).toMatchObject({ available: false, reason: expect.stringContaining("config layer mismatch") });
  if (!capability.available) expect(capability.reason).toContain(named);
});

it.each([
  ["null", null],
  ["空の object", {}],
  ["盤面自身の forced_login_method が生む allowedLoginMethods だけ", { allowedLoginMethods: ["chatgpt"], allowedApprovalPolicies: null }],
])("requirements が %s なら封じ込めは成立したまま(ADR 0358 決定4)", async (_, requirements) => {
  expect(await checkCodexCapability(async () => ({ ...VALID, requirements }), BOARD_CODEX_HOME)).toEqual({ available: true });
});

it.each([
  ["盤面の値でない allowedLoginMethods", { allowedLoginMethods: ["apikey"] }, 'allowedLoginMethods: [\\"apikey\\"]'],
  ["ほかの key に値", { allowedLoginMethods: ["chatgpt"], allowedSandboxModes: ["read-only"] }, "allowedSandboxModes"],
])("requirements に%sがあれば封じ込めを不成立にし、その key を名指す(ADR 0358 決定4)", async (_, requirements, named) => {
  const capability = await checkCodexCapability(async () => ({ ...VALID, requirements }), BOARD_CODEX_HOME);
  expect(capability).toMatchObject({ available: false, reason: expect.stringContaining("requirements mismatch") });
  if (!capability.available) {
    expect(capability.reason).toContain(named);
    expect(capability.reason).not.toContain("allowedLoginMethods: [\\\"chatgpt\\\"]");
  }
});

it("config が空で folder も無い層は type を問わず封じ込めを成立させたまま(ADR 0358 決定4 追記)", async () => {
  const absent = { empty: true, folderPresent: false };
  const configLayers = [...VALID.configLayers, layer("system", "/etc/codex", absent), layer("project", "/ws/.codex", absent)];
  expect(await checkCodexCapability(async () => ({ ...VALID, configLayers }), BOARD_CODEX_HOME)).toEqual({ available: true });
});

it.each([
  ["system の folder", layer("system", "/etc/codex", { empty: true }), "system (/etc/codex)"],
  ["project の dotCodexFolder", layer("project", "/ws/.codex", { empty: true }), "project (/ws/.codex)"],
])("config が空でも%sが在れば封じ込めを不成立にし、folder を名指す(ADR 0358 決定4 追記)", async (_, extra, named) => {
  const capability = await checkCodexCapability(async () => ({ ...VALID, configLayers: [...VALID.configLayers, extra] }), BOARD_CODEX_HOME);
  expect(capability).toMatchObject({ available: false, reason: expect.stringContaining(`config layer mismatch: expected [], observed ["${named}"]`) });
});

it("folder の stat が ENOENT 以外で失敗すれば preflight failed に倒し、理由文に folder を挙げる(ADR 0358 決定4 追記)", async () => {
  const eacces = (folder: string) => {
    if (folder === "/etc/codex") throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
  };
  const { capability } = await driveCodexPreflight("complete", { statFolder: eacces });
  expect(await capability).toMatchObject({ available: false, reason: expect.stringMatching(/^Codex containment preflight failed: .*\/etc\/codex/) });
});

it("盤面所有の user 層は realpath 同士で照らし、symlink の綴り違いでも成立する(ADR 0358 決定4)", async () => {
  const real = await tempDir("tidepool-codex-home-real-");
  const linked = join(await tempDir("tidepool-codex-home-link-"), "codex-home");
  symlinkSync(real, linked);
  // 盤面の CODEX_HOME は symlink の綴り、Codex の報告は実体の綴り。config.toml 自体は無い
  const configLayers = [layer("sessionFlags", null), layer("user", realpathSync(real), { path: join(realpathSync(real), "config.toml") })];
  const hooks = boardHookRegistrations(linked);
  expect(await checkCodexCapability(async () => ({ ...VALID, hooks, configLayers }), linked)).toEqual({ available: true });
});

it("版上げの適合試験が渡す固定の版は version 行の照合だけを差し替え、他の面は照合したまま(#1385)", async () => {
  const next = { ...VALID, cliVersion: "codex-cli 0.151.0" };
  expect(await checkCodexCapability(async () => next, BOARD_CODEX_HOME, "codex-cli 0.151.0")).toEqual({ available: true });

  const drifted = await checkCodexCapability(
    async () => ({ ...next, agentsMdLayer: ["# AGENTS.md instructions"] }),
    BOARD_CODEX_HOME,
    "codex-cli 0.151.0",
  );
  expect(drifted).toMatchObject({ available: false, reason: expect.stringContaining("agents.md mismatch") });
});

it.each([
  [
    "ベンダーが増やした未知の名前",
    { ...CODEX_FEATURE_SNAPSHOT, vendor_new_thing: "true" },
    "vendor_new_thing (expected absent, observed true)",
  ],
  [
    "既存の名前が false から true へ転ぶ",
    { ...CODEX_FEATURE_SNAPSHOT, code_mode: "true" },
    "code_mode (expected false, observed true)",
  ],
  [
    "期待していた名前が面から消える",
    Object.fromEntries(Object.entries(CODEX_FEATURE_SNAPSHOT).filter(([name]) => name !== "computer_use")),
    "computer_use (expected false, observed absent)",
  ],
] as const)("feature 面の%sは preflight を倒し、reason は差分だけを載せる", async (_, features, expected) => {
  const capability = await checkCodexCapability(async () => ({ ...VALID, features }), BOARD_CODEX_HOME);
  expect(capability.available).toBe(false);
  if (!capability.available) {
    expect(capability.reason).toContain(expected);
    expect(capability.reason).not.toContain("apply_patch_freeform");
  }
});

it("届かなかった理由は期待値と観測値の両方を名指す(ADR 0124 決定4)", async () => {
  const capability = await checkCodexCapability(async () => ({ ...VALID, workerPrompts: [] }), BOARD_CODEX_HOME);
  expect(capability.available).toBe(false);
  if (!capability.available) {
    expect(capability.reason).toContain(JSON.stringify(CODEX_PROMPT_MARKER));
    expect(capability.reason).toContain("observed []");
  }
});

// 実物の `codex debug prompt-input` 出力(0.147.0、運用者の config から隔離した盤面所有の
// CODEX_HOME で叩いたもの)。採取時は preflight と同じ config 列だったが、その後 preflight から
// `features.multi_agent=false` が外れた(ADR 0134 決定1)—— ここが読むのは marker と skills だけで
// feature 値も `-c` 列も見ないので採り直していない。
// workspace のパスだけ無害な固定値へ、marker だけ実装の定数へ置換してある。
const promptInput = (name: string) =>
  readFileSync(new URL(`fixtures/codex-prompt-input-${name}.json`, import.meta.url), "utf8");

// user-prefix is a codex-cli 0.163.0 capture with an empty developer override and the shared short probe on argv.
it("prompt-input の user item に盤面とtaskの区切り付き全文が載る(ADR 0326)", () => {
  expect(observedWorkerPrompts(promptInput("user-prefix"))).toEqual([CODEX_PROMPT_MARKER]);
  expect(observedWorkerPrompts(promptInput("no-marker"))).toEqual([]);

  // 同じ文字列が developer item に載っているだけの形(別の層に載った)は観測に数えない
  const items = JSON.parse(promptInput("no-marker")) as Array<{ content: Array<{ type: string; text: string }> }>;
  items[0]!.content.push({ type: "input_text", text: CODEX_PROMPT_MARKER });
  expect(observedWorkerPrompts(JSON.stringify(items))).toEqual([]);
});

// global-agents-md は no-marker に、実物の codex-cli 0.147.0 を新しい CODEX_HOME
// (AGENTS.md に `TIDEPOOL_GLOBAL_AGENTS_MARKER` だけを書いたもの)で叩いて採った part を、
// `<environment_context>` を持つ user item の先頭へ逐語で差し込んだもの(ADR 0148 の実測、issue #697)。
const GLOBAL_AGENTS_MD = "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nTIDEPOOL_GLOBAL_AGENTS_MARKER\n</INSTRUCTIONS>";

it("prompt-input の user item に載った AGENTS.md の層だけを、見出し行で拾う(ADR 0148 決定2)", () => {
  expect(observedAgentsMdLayer(promptInput("global-agents-md"))).toEqual(["# AGENTS.md instructions"]);
  expect(observedAgentsMdLayer(promptInput("no-marker"))).toEqual([]);

  // project の形(`project_doc_max_bytes` が効いていないとき、0.147.0 で見出しに `for <path>` が付く)も同じ層
  const project = JSON.parse(promptInput("no-marker")) as Array<{ role: string; content: Array<{ type: string; text: string }> }>;
  project[3]!.content.unshift({
    type: "input_text",
    text: "# AGENTS.md instructions for /home/board/workspace\n\n<INSTRUCTIONS>\nPROJECT_MARKER\n</INSTRUCTIONS>",
  });
  expect(observedAgentsMdLayer(JSON.stringify(project))).toEqual(["# AGENTS.md instructions for /home/board/workspace"]);

  // 同じ文面が developer item に載っているだけの形は AGENTS.md の層に数えない
  const items = JSON.parse(promptInput("no-marker")) as Array<{ role: string; content: Array<{ type: string; text: string }> }>;
  items.find((item) => item.role === "developer")!.content.push({ type: "input_text", text: GLOBAL_AGENTS_MD });
  expect(observedAgentsMdLayer(JSON.stringify(items))).toEqual([]);
});

// 実物の `codex debug prompt-input` 出力(0.147.0、運用者の config から隔離した空の CODEX_HOME・
// HOME で `-c forced_login_method="chatgpt"` だけ渡して叩いたもの)。system skill は初回起動時に
// 自動配置されるので `skills.config` は渡していない —— 無効化しない形。cwd も空の workspace で、
// closedSurfaceConfig・developer marker は付けていない —— ここが読むのは `<skills_instructions>`
// の中身だけなので不要。CODEX_HOME・workspace のパスだけ無害な固定値へ置換してある。
it("prompt-input の skills_instructions から、有効な skill 名だけを拾う(#699)", () => {
  expect(observedSkills(promptInput("skills-enabled"))).toEqual([
    "imagegen",
    "openai-docs",
    "plugin-creator",
    "skill-creator",
    "skill-installer",
  ]);
  expect(observedSkills(promptInput("user-prefix"))).toEqual(["imagegen", "openai-docs", "skill-creator", "skill-installer"]);
  expect(observedSkills(promptInput("no-marker"))).toEqual([]);
});

// 実物の `hooks/list` 応答の `result`(codex-cli 0.147.0、盤面所有の CODEX_HOME、model 呼び出し無し。
// `initialize` → `initialized` → `hooks/list {"cwds":[]}` を app-server へ流して得たもの)。
// `cwd` と `command` だけ無害な固定パスへ置換してある —— vendor は `command` を realpath せず、
// 渡した文字列をそのまま返す。
const hooksListResult = () =>
  JSON.parse(readFileSync(new URL("fixtures/codex-hooks-list.json", import.meta.url), "utf8"));

it("hooks/list の応答から、盤面が照合する登録の項目だけを取り出す(ADR 0130 決定3)", () => {
  expect(observedHooks(hooksListResult()).hooks).toEqual([RECORDED_HOOK]);

  // 登録が1つも無い形の2種: cwd の entry 自体が無い / entry はあるが hooks が空
  expect(observedHooks({ data: [] }).hooks).toEqual([]);
  const empty = hooksListResult();
  empty.data[0].hooks = [];
  expect(observedHooks(empty).hooks).toEqual([]);

  // vendor の schema では matcher / command とも optional かつ nullable —— 欠けた形は null に揃える
  const bare = hooksListResult();
  delete bare.data[0].hooks[0].matcher;
  bare.data[0].hooks[0].command = null;
  expect(observedHooks(bare).hooks).toEqual([{ ...RECORDED_HOOK, matcher: null, command: null }]);

  // 複数件は cwd を跨いでも並びのまま畳む
  const many = hooksListResult();
  const second = { ...many.data[0].hooks[0], matcher: "Bash", enabled: false };
  many.data.push({ ...many.data[0], hooks: [second] });
  expect(observedHooks(many).hooks).toEqual([
    RECORDED_HOOK,
    { ...RECORDED_HOOK, matcher: "Bash", enabled: false },
  ]);
});

it("hooks/list の応答から、vendor 診断(errors / warnings)を cwd を跨いで取り出す(#734)", () => {
  expect(observedHooks(hooksListResult()).hookDiagnostics).toEqual([]);

  const diagnosed = hooksListResult();
  diagnosed.data[0].errors = [{ message: "invalid matcher", path: "/<session-flags>/config.toml" }];
  diagnosed.data.push({ cwd: "/board/other", hooks: [], warnings: ["hook skipped"], errors: [] });
  expect(observedHooks(diagnosed).hookDiagnostics).toEqual([
    "error: invalid matcher (/<session-flags>/config.toml)",
    "warning: hook skipped",
  ]);

  // 診断の欄が欠けた形でも、登録の読み出し(= 照合の判定)は変わらない
  const bare = hooksListResult();
  delete bare.data[0].errors;
  delete bare.data[0].warnings;
  expect(observedHooks(bare)).toEqual({ hooks: [RECORDED_HOOK], hookDiagnostics: [] });
});

// 実物の `skills/list` 応答の `result`(codex-cli 0.147.0。空の CODEX_HOME・HOME で、app-server を空の cwd に起こし
// `initialize` → `initialized` → `skills/list {"cwds":[B, P/sub], "forceReload":true}` を流したもの —— #1948 の実測 2)。
// B は `.agents/skills/flat`・入れ子の `pack/inner`・symlink の `linked -> ../../vendor/linked` を、親 repo P は
// `.agents/skills/ancestor` を持ち、HOME は `.agents/skills/home-skill` を持つ。closed / one-enabled は同じ要求を
// `--strict-config -c skills.config=[…]` で流したもの(one-enabled は flat だけ閉じない)。scratch のパスだけ `/board/fixture` へ置換してある。
/** fixture の要求の cwds(B と、親 repo P の子 P/sub)。 */
const FIXTURE_CWDS = ["/board/fixture/ws/B", "/board/fixture/ws/P/sub"];

it("skills/list の応答から、scope を問わず返った path を cwd を跨いで重ねずに取り出す —— symlink は実体の path で返る(ADR 0259 決定2)", () => {
  expect(listedSkillPaths(codexSkillsList(), FIXTURE_CWDS)).toEqual([
    "/board/fixture/ws/B/.agents/skills/flat/SKILL.md",
    "/board/fixture/ws/B/.agents/skills/pack/inner/SKILL.md",
    "/board/fixture/ws/B/vendor/linked/SKILL.md",
    "/board/fixture/home/.agents/skills/home-skill/SKILL.md",
    "/board/fixture/codex-home/skills/.system/imagegen/SKILL.md",
    "/board/fixture/codex-home/skills/.system/openai-docs/SKILL.md",
    "/board/fixture/codex-home/skills/.system/plugin-creator/SKILL.md",
    // 暗黙の呼び出しを許さない system skill —— prompt-input の一覧には出ない
    "/board/fixture/codex-home/skills/.system/review-agent/SKILL.md",
    "/board/fixture/codex-home/skills/.system/skill-creator/SKILL.md",
    "/board/fixture/codex-home/skills/.system/skill-installer/SKILL.md",
    "/board/fixture/ws/P/.agents/skills/ancestor/SKILL.md",
  ]);
  // 読めない応答は投げる —— 列挙の失敗として spawn_failed に倒れる(決定6)
  expect(() => listedSkillPaths({ data: [{ cwd: "/board/fixture/ws/B" }] }, ["/board/fixture/ws/B"])).toThrow();
});

it.each([
  ["entry が1つも無い", { data: [] }],
  ["別の cwd の entry しか無い", { data: [{ cwd: "/board/fixture/ws/other", skills: [], errors: [] }] }],
])("要求した cwd の entry が無い skills/list の応答(%s)は、列挙でも観測でも「skill 無し」と読まずに投げる(ADR 0259 決定6)", (_, result) => {
  expect(() => listedSkillPaths(result, ["/board/fixture/ws/B"])).toThrow("/board/fixture/ws/B");
  expect(() => enabledSkills(result, ["/board/fixture/ws/B"], new Set())).toThrow("/board/fixture/ws/B");
});

// 実物の `skills/list` 応答の `result`(codex-cli 0.147.0、Lima VM、#893 の実測)。CODEX_HOME に `skills/foo698/SKILL.md` と、
// その path を `[[skills.config]] enabled = false` にする config.toml を置き、上と同じ要求を `cwds:[C9]` で流したもの。
// 盤面所有の config.toml(列挙の app-server は読む)が disable した skill も、`skills[]` から消えずに `enabled: false` で返る。
// spawn は `--ignore-user-config` でその config.toml を読まない —— 列挙が有効な skill だけを閉じると、この skill は worker に載る。
it("盤面所有の config.toml が disable した user skill も、列挙は enabled を見ずに閉じる —— worker はその disable を読まない(#893 / ADR 0147)", () => {
  const result = JSON.parse(
    readFileSync(new URL("fixtures/codex-skills-list-user-config-disabled.json", import.meta.url), "utf8"),
  );
  expect(listedSkillPaths(result, ["/board/fixture/ws/C9"])).toContain("/board/fixture/codex-home/skills/foo698/SKILL.md");
});

it("列挙の全部を閉じた設定を当てた skills/list の応答から、まだ有効と報告された skill を名前と path で拾う —— `[]` の agent・回答時の再検査・適合試験の形(ADR 0259 決定3 / ADR 0337 決定3)", () => {
  expect(enabledSkills(codexSkillsList("closed"), FIXTURE_CWDS, new Set())).toEqual([]);
  expect(enabledSkills(codexSkillsList("one-enabled"), FIXTURE_CWDS, new Set())).toEqual([
    "flat (/board/fixture/ws/B/.agents/skills/flat/SKILL.md)",
  ]);
  expect(() => enabledSkills({}, FIXTURE_CWDS, new Set())).toThrow();
});

it("封じ込めの述語は盤面が許した path の外だけを問う —— 許した path が有効なのは不成立にしない(ADR 0337 決定3)", () => {
  const flat = "/board/fixture/ws/B/.agents/skills/flat/SKILL.md";
  expect(enabledSkills(codexSkillsList("one-enabled"), FIXTURE_CWDS, new Set([flat]))).toEqual([]);
  expect(enabledSkills(codexSkillsList("one-enabled"), FIXTURE_CWDS, new Set(["/board/fixture/ws/B/.agents/skills/pack/inner/SKILL.md"]))).toEqual([`flat (${flat})`]);
});

// 合成の `skills/list` の result(採ったものではない)を実物の木に置いて翻訳する。規則が分ける形を1つずつ置く: 入れ子・checkout の中の
// link の実体(Codex は実体の path で返す)・checkout の中を指す skill dir の link(alias、返る綴りのまま記録する)・外を指す link・外を指す
// skill dir の link(返る path は checkout の下、実体は外 —— #2816 の教訓)・解決できない path・親 repo の `repo`・`user`・同名の `repo` と
// `system`・`repo` の中の `name` 重複・知らない scope。flat は列挙で `enabled: false`(盤面所有の config.toml の disable の形、#893)。
type SkillsListResult = { data: Array<{ cwd: string; skills: Array<{ name: string; path: string; scope?: string; enabled: boolean }> }> };
async function translationTree() {
  const root = realpathSync(await tempDir("tidepool-codex-translation-"));
  const ws = join(root, "ws/T");
  const skill = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "");
  };
  for (const dir of ["flat", "pack/inner", "shared", "dup-a", "dup-b"]) skill(join(ws, ".agents/skills", dir));
  for (const dir of ["ws/T/vendor/linked", "ws/T/real-alias", "elsewhere/outside-link", "elsewhere/via-dir-link", "ws/.agents/skills/ancestor"]) skill(join(root, dir));
  symlinkSync("../../real-alias", join(ws, ".agents/skills/alias"));
  symlinkSync(join(root, "elsewhere/via-dir-link"), join(ws, ".agents/skills/via-dir-link"));
  const listed = JSON.parse(
    readFileSync(new URL("fixtures/codex-skills-list-translation.json", import.meta.url), "utf8").replaceAll("/board/fixture", root),
  ) as SkillsListResult;
  const path = (name: string) => listed.data[0]!.skills.find((s) => s.name === name)!.path;
  return { ws, listed, path, all: listed.data[0]!.skills.map((s) => s.path) };
}

/** 閉じた設定を正直に当てる観測: 閉じた path を無効、それ以外を有効と答える。 */
function honestObservation(listed: SkillsListResult, closed: ReadonlySet<string>): SkillsListResult {
  const observed = structuredClone(listed);
  for (const skill of observed.data[0]!.skills) skill.enabled = !closed.has(skill.path);
  return observed;
}

/** 列挙には `listed`、観測には `observe(閉じた path)` を答える app-server で、Codex の (codex, workspace) の組の検査を撃つ。 */
function contain(
  ws: string,
  listed: SkillsListResult,
  allowlist: string[],
  observe = (closed: ReadonlySet<string>) => honestObservation(listed, closed),
  copies?: { root: string; names: ReadonlySet<string> },
) {
  const call = fakeAppServerCall((args) => {
    if (!args.includes("--strict-config")) return listed;
    const line = args.find((arg) => arg.startsWith("skills.config="))!;
    return observe(new Set([...line.matchAll(/path=("(?:[^"\\]|\\.)*")/g)].map((match) => JSON.parse(match[1]!) as string)));
  }).call;
  return codexWorkspaceContainment({ call, executable: "/opt/codex", env: {}, workspace: ws, allowlist, copies, config: (translation) => [closedSkillsConfig(translation.deny)] });
}

/** spawn の `HOME` の `.agents/skills` に写しを置き、Codex が `user` scope で返す形を列挙に足す。人間が盤面の CODEX_HOME に置いた同じ名前の
 *  `user` の skill(`shared`)と、`HOME` の外の `user` の skill(`skill-creator`、写しの root の外)も足す。 */
async function withCopies(tree: Awaited<ReturnType<typeof translationTree>>, names: string[]) {
  const root = join(dirname(tree.ws), "..", "spawn-home/.agents/skills");
  const copy = (name: string) => join(root, name, "SKILL.md");
  mkdirSync(root, { recursive: true });
  for (const name of names) {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(copy(name), "");
  }
  const human = join(dirname(tree.ws), "..", "codex-home/skills/shared/SKILL.md");
  const stray = join(dirname(tree.ws), "..", "elsewhere/skill-creator/SKILL.md");
  tree.listed.data[0]!.skills.push(
    ...names.map((name) => ({ name, path: copy(name), scope: "user", enabled: true })),
    { name: "shared", path: human, scope: "user", enabled: true },
    { name: "skill-creator", path: stray, scope: "user", enabled: true },
  );
  return { copies: { root: realpathSync(root), names: new Set(names) }, copy, human, stray };
}

it("Codex の翻訳は scope と盤面の realpath で2集合を正に分け、checkout の外・user・知らない scope・name 重複はどちらにも入れない —— 列挙の enabled は見ず、path は Codex が返した綴りで記録する(ADR 0335 決定5 / ADR 0337 決定2)", async () => {
  const tree = await translationTree();
  const { translation, capability } = await contain(tree.ws, tree.listed, ["*"]);
  const skillCreator = tree.listed.data[0]!.skills.find((s) => s.scope === "system" && s.name === "skill-creator")!.path;
  const shared = tree.listed.data[0]!.skills.find((s) => s.scope === "repo" && s.name === "shared")!.path;
  const open = [tree.path("flat"), tree.path("inner"), tree.path("linked"), tree.path("alias"), shared, skillCreator];

  expect(capability).toEqual({ available: true });
  expect(translation).toEqual({
    workspace: ["flat", "inner", "linked", "alias", "shared"],
    // 同名は checkout 側が勝ち、同梱の shared は host から外れる
    host: ["skill-creator"],
    permitted: ["flat", "inner", "linked", "alias", "shared", "skill-creator"],
    // alias は実体(real-alias)でなく worker が見る綴り
    paths: { flat: open[0], inner: open[1], linked: open[2], alias: join(tree.ws, ".agents/skills/alias/SKILL.md"), shared, "skill-creator": skillCreator },
    withheld: [],
    deny: tree.all.filter((path) => !open.includes(path)),
  });
});

it(".agents/skills 自体が checkout の外への link なら、返る path が checkout の下でも運ぶ集合に入れない(ADR 0335 決定1 / #2816)", async () => {
  const root = realpathSync(await tempDir("tidepool-codex-skills-dir-link-"));
  const ws = join(root, "ws");
  mkdirSync(join(root, "elsewhere/skills/x"), { recursive: true });
  writeFileSync(join(root, "elsewhere/skills/x/SKILL.md"), "");
  mkdirSync(join(ws, ".agents"), { recursive: true });
  symlinkSync(join(root, "elsewhere/skills"), join(ws, ".agents/skills"));
  const listed = { data: [{ cwd: ws, skills: [{ name: "x", path: join(ws, ".agents/skills/x/SKILL.md"), scope: "repo", enabled: true }] }] };

  expect((await contain(ws, listed, ["*"])).translation).toMatchObject({ workspace: [], permitted: [], deny: [join(ws, ".agents/skills/x/SKILL.md")] });
});

it.each([
  ["@workspace", ["@workspace"], ["flat", "inner", "linked", "alias", "shared"], []],
  ["@host", ["@host"], ["skill-creator"], ["skill-creator"]],
  ["名前(どちらの集合にも無い名前は開かない)", ["flat", "home-skill", "ancestor", "outside-link", "via-dir-link", "gone", "dupname", "odd"], ["flat"], []],
  ["同梱の同名", ["shared"], ["shared"], []],
  ["名前:*", ["pack:*"], [], []],
  ["[]", [], [], []],
])("allowlist の entry は Claude と同じ語彙で2集合の中だけを開き、`workspace` は列挙から埋まり、`host` は閉じていない同梱だけ(%s)(ADR 0335 決定1 / ADR 0337 決定2 / ADR 0501 決定3)", async (_, allowlist, permitted, host) => {
  const tree = await translationTree();
  const { translation } = await contain(tree.ws, tree.listed, allowlist);
  expect(translation.permitted).toEqual(permitted);
  expect(Object.keys(translation.paths)).toEqual(permitted);
  expect(translation.deny).toEqual(tree.all.filter((path) => !Object.values(translation.paths).includes(path)));
  expect({ workspace: translation.workspace, host: translation.host }).toEqual({ workspace: ["flat", "inner", "linked", "alias", "shared"], host });
});

it("写しを届けた名前は spawn の HOME の写しの path だけを許し、checkout の元・同梱・同じ名前の他の user の skill を path で閉じる(ADR 0497 決定5・7 / ADR 0501 決定3 / ADR 0510 決定2)", async () => {
  const tree = await translationTree();
  const { copies, copy, human, stray } = await withCopies(tree, ["shared", "skill-creator"]);
  const { translation, capability } = await contain(tree.ws, tree.listed, ["@workspace"], undefined, copies);
  const bundled = (name: string) => tree.listed.data[0]!.skills.find((s) => s.scope === "system" && s.name === name)!.path;

  expect(capability).toEqual({ available: true });
  expect(translation).toMatchObject({
    workspace: ["flat", "inner", "linked", "alias", "shared"],
    // 写しに閉じられた同梱は host に数えない
    host: [],
    permitted: ["flat", "inner", "linked", "alias", "shared", "skill-creator"],
    paths: { shared: copy("shared"), "skill-creator": copy("skill-creator") },
  });
  expect(translation.deny).toEqual(expect.arrayContaining([tree.path("shared"), bundled("shared"), bundled("skill-creator"), human, stray]));
  expect(translation.deny).not.toEqual(expect.arrayContaining([copy("shared")]));
});

it("frontmatter が違反した checkout の skill は、link の実体でも名前が重複していても閉じて届けなかった列に載せ、運ぶ集合に残し、同名の同梱も開かない(ADR 0472 決定2・4)", async () => {
  const tree = await translationTree();
  const dup = tree.listed.data[0]!.skills.filter((s) => s.name === "dupname")[1]!.path;
  for (const path of [tree.path("linked"), tree.path("alias"), tree.path("shared"), dup, tree.path("outside-link")]) writeFileSync(path, "---\nallowed-tools: Bash\n---\nbody\n");
  writeFileSync(tree.path("inner"), "---\nname: inner\n");
  const { translation, capability } = await contain(tree.ws, tree.listed, ["*"]);

  expect(capability).toEqual({ available: true });
  expect(translation).toMatchObject({
    workspace: ["flat", "inner", "linked", "alias", "shared"],
    host: ["skill-creator"],
    permitted: ["flat", "skill-creator"],
    withheld: [
      { name: "inner", path: ".agents/skills/pack/inner/SKILL.md", unparseable: expect.any(String) },
      { name: "linked", path: "vendor/linked/SKILL.md", keys: ["allowed-tools"] },
      { name: "alias", path: ".agents/skills/alias/SKILL.md", keys: ["allowed-tools"] },
      { name: "shared", path: ".agents/skills/shared/SKILL.md", keys: ["allowed-tools"] },
      { name: "dupname", path: ".agents/skills/dup-b/SKILL.md", keys: ["allowed-tools"] },
    ],
  });
  expect(translation.deny).toEqual(tree.all.filter((path) => !Object.values(translation.paths).includes(path)));
});

it("元の skill の frontmatter が違反していても、写しを届けた名前は写しの path で許したままにする(ADR 0472 決定3 / ADR 0497 決定5)", async () => {
  const tree = await translationTree();
  const { copies, copy } = await withCopies(tree, ["shared"]);
  writeFileSync(tree.path("shared"), "---\nallowed-tools: Bash\n---\nbody\n");
  const { translation } = await contain(tree.ws, tree.listed, ["@workspace"], undefined, copies);

  expect(translation.paths.shared).toBe(copy("shared"));
  expect(translation.withheld).toEqual([{ name: "shared", path: ".agents/skills/shared/SKILL.md", keys: ["allowed-tools"] }]);
  expect(translation.deny).toContain(tree.path("shared"));
});

it("写しを届けた名前の元の enabled=false が効かなければ、元の path は許可の外なので spawn 前の検査が不成立にする(ADR 0501 決定2)", async () => {
  const tree = await translationTree();
  const { copies } = await withCopies(tree, ["shared"]);
  const original = tree.path("shared");
  const { capability } = await contain(tree.ws, tree.listed, ["*"], (closed) => {
    const observed = honestObservation(tree.listed, closed);
    observed.data[0]!.skills.find((s) => s.path === original)!.enabled = true;
    return observed;
  }, copies);

  expect(capability).toEqual({ available: false, reason: expect.stringContaining(`Codex still reports these skills enabled: shared (${original}).`) });
});

it("写しが列挙に無い名前は許さず、元も閉じたまま —— 写しの root の外の user の skill は写しに数えない", async () => {
  const tree = await translationTree();
  const { copies, human } = await withCopies(tree, []);
  const { translation } = await contain(tree.ws, tree.listed, ["*"], undefined, { ...copies, names: new Set(["shared"]) });

  expect(translation.permitted).not.toContain("shared");
  expect(translation.deny).toEqual(expect.arrayContaining([tree.path("shared"), human]));
});

it("観測後の許可は解決 ∩ 観測で有効と答えた集合で、観測で無効だった許可候補は deny に戻る(ADR 0337 決定2)", async () => {
  const tree = await translationTree();
  const { translation, capability } = await contain(tree.ws, tree.listed, ["@workspace"], (closed) => {
    const observed = honestObservation(tree.listed, closed);
    observed.data[0]!.skills.find((s) => s.name === "flat")!.enabled = false;
    return observed;
  });
  expect(capability).toEqual({ available: true });
  expect(translation.permitted).toEqual(["inner", "linked", "alias", "shared"]);
  expect(translation.deny).toContain(tree.path("flat"));
  expect(translation.workspace).toEqual(["flat", "inner", "linked", "alias", "shared"]);
});

it("観測にだけ現れた許していない skill が有効なら、閉じたものとして不成立にする —— 列挙と観測の間に現れた path も fail closed(ADR 0337 決定3)", async () => {
  const tree = await translationTree();
  const late = join(tree.ws, ".agents/skills/late/SKILL.md");
  const { capability } = await contain(tree.ws, tree.listed, ["@workspace"], (closed) => {
    const observed = honestObservation(tree.listed, closed);
    observed.data[0]!.skills.push({ name: "late", path: late, scope: "repo", enabled: true });
    return observed;
  });
  expect(capability).toEqual({ available: false, reason: expect.stringContaining(`Codex still reports these skills enabled: late (${late}).`) });
});

it("scope の無い skills/list の応答は parse 失敗として投げる —— 版の変化で scope を読めない状態を通さない(ADR 0259 決定6)", async () => {
  const tree = await translationTree();
  delete tree.listed.data[0]!.skills[0]!.scope;
  await expect(contain(tree.ws, tree.listed, ["*"])).rejects.toThrow();
});

it.each([
  ["errors", "error: invalid matcher (/<session-flags>/config.toml)"],
  ["warnings", "warning: hook skipped"],
])("hook 不一致の reason は vendor の %s を添える(#734)", async (_, diagnostic) => {
  const capability = await checkCodexCapability(
    async () => ({ ...VALID, hooks: [], hookDiagnostics: [diagnostic] }),
    BOARD_CODEX_HOME,
  );
  expect(capability.available).toBe(false);
  if (!capability.available) expect(capability.reason).toContain(diagnostic);
});

it.each<[string, () => Promise<never>]>([
  ["reject", () => Promise.reject(new Error("the canary did not complete (limit)"))],
  ["同期の throw", () => { throw new Error("the canary did not complete (limit)"); }],
])("知らない例外での probe の%sは、文面が打ち切りに見えても観測不能ではなく不成立で、理由は失敗を言う(ADR 0537 決定2)", async (_shape, probe) => {
  expect(await checkCodexCapability(probe, BOARD_CODEX_HOME)).toEqual({ available: false, reason: "Codex containment preflight failed: Error: the canary did not complete (limit)" });
});

it("診断が空なら hook 不一致の reason は変更前と同じ文字列(#734)", async () => {
  expect(await checkCodexCapability(async () => ({ ...VALID, hooks: [] }), BOARD_CODEX_HOME)).toEqual({
    available: false,
    reason: `Codex containment preflight hook mismatch: expected ${JSON.stringify(BOARD_HOOKS.map((hook) => JSON.stringify(hook)).sort().map((hook) => JSON.parse(hook)))}, observed []`,
  });
});

it("hook 以外の行の不一致には vendor 診断を添えない(#734)", async () => {
  const capability = await checkCodexCapability(
    async () => ({ ...VALID, workerPrompts: [], hookDiagnostics: ["warning: hook skipped"] }),
    BOARD_CODEX_HOME,
  );
  expect(capability.available).toBe(false);
  if (!capability.available) expect(capability.reason).not.toContain("hook skipped");
});

it("hook が一致していれば warnings があっても封じ込めは成立する(#734)", async () => {
  expect(
    await checkCodexCapability(async () => ({ ...VALID, hookDiagnostics: ["warning: hook skipped"] }), BOARD_CODEX_HOME),
  ).toEqual({ available: true });
});

it("the public queue and answer routes expose a durable Harness-scoped stop without halting another route", async () => {
  let codexHealthy = false;
  const tidepool = await bootTidepool({
    taskExecutionCandidates: (task) =>
      executionSettingsFor(
        tidepool.db,
        { provider: [task.assignee === "codex-agent" ? "openai" : "anthropic"] },
        task,
      ),
    harnessContainment: async (harness) =>
      harness === "codex" && !codexHealthy
        ? { available: false, reason: "permission canary failed" }
        : { available: true },
  });
  try {
    const codex = await registerWork(
      tidepool,
      "Codex waits for its Harness",
      undefined,
      "codex-agent",
    );
    const claude = await registerWork(
      tidepool,
      "Claude keeps flowing",
      undefined,
      "claude-agent",
    );
    await api(tidepool.baseUrl, "POST", `/api/tasks/${claude.id}/move`, { after: null });
    await vi.waitFor(() => expect(tidepool.worker.started.map((task) => task.id)).toEqual([claude.id]));

    const queue = (await api(tidepool.baseUrl, "GET", "/api/queue")).json as { tasks: any[] };
    expect(queue.tasks.find((task) => task.id === codex.id)?.status).toBe("skipped");
    const question = await servedQuarantineQuestion(tidepool, "harnessContainment", "codex");
    expect(question?.question_items[0].options).toEqual(["repaired by hand"]);

    const refused = await api(tidepool.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
      answers: ["repaired by hand"],
    });
    expect(refused.status).toBe(409);
    codexHealthy = true;
    const accepted = await api(tidepool.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
      answers: ["repaired by hand"],
    });
    expect(accepted.status).toBe(200);
  } finally {
    await tidepool.stop();
  }
});

it("codex が PATH に無ければ、preflight は起こさず、合成した path ではなく PATH に見つからないことを理由にする(#683)", async () => {
  const codex = resolveCodexExecutable(await tempDir("tidepool-empty-path-"));
  const capability = await createCodexCapabilityCheck({
    ...codex,
    codexHome: "/nonexistent/codex-home",
    codexHomesDir: await tempDir("tidepool-codex-homes-"),
    call: asBoardCall(() => {
      throw new Error("preflight must not spawn an absent codex");
    }),
  })();

  expect(capability).toEqual({ available: false, reason: "Codex containment preflight failed: codex was not found on PATH when the board started" });
  expect(JSON.stringify(capability)).not.toContain(codex.executable);
});

it("quarantine の resolver が codex を経路にする agent を返さなければ、起動時に codex の Harness 検査は走らず question は立たない(#683)", async () => {
  t = await bootTidepool({
    quarantineResolvers: { harnessContainment: (harnesses) => (harnesses.includes("codex") ? [] : ["tako"]) },
    harnessContainment: async (harness) =>
      harness === "codex" ? { available: false, reason: "codex was not found on PATH" } : { available: true },
  });

  expect(((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).filter((task) => task.type === "question" && task.status === "todo")).toEqual([]);
});

it("quarantine の resolver が codex を経路にする agent を返せば、起動時に codex の Harness 検査が走り、失敗は question を立てる(#683)", async () => {
  t = await bootTidepool({
    quarantineResolvers: { harnessContainment: (harnesses) => (harnesses.includes("codex") ? ["codex-agent"] : ["tako"]) },
    harnessContainment: async (harness) =>
      harness === "codex" ? { available: false, reason: "codex was not found on PATH" } : { available: true },
  });

  expect(((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).filter((task) => task.type === "question" && task.status === "todo")).toMatchObject([
    { question_quarantine_kind: "harnessContainment", question_quarantine_value: "codex" },
  ]);
});
