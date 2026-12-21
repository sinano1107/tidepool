import { z } from "zod";
import {
  type Row,
  rowOf,
  type SandboxWrites,
  type SymlinkWrites,
  sandboxWritesVerdict,
  symlinkWritesVerdict,
  unmeasured,
  type Verdict,
} from "./claude-cli-conformance.js";
import { type CodexAppServerProbeResult, type compatibilityCheck, modelListResponse, whyRowUnlisted } from "./codex-app-server.js";
import { codexTokenUsage, HOOK_LEDGER_TOOLS, parseJsonl, readCodexUsage, readTurnFailure } from "./codex-stream-reader.js";
import { ENUMERATED_CONFIG_LAYERS, observedAgentsMdLayer, observedConfigLayers, requirementsOutsideBoard, type WorkerProfile } from "./codex-worker.js";
import type { ContainmentCapability } from "./containment.js";
import { EFFORT_LEVELS } from "./effort.js";
import { SEED_EXECUTION_SETTINGS } from "./execution-setting.js";

/** 床の決定が及ぶプロファイル(ADR 0519 決定4)。`profile` を取る観測は、worker の形(`workerShape`)をそのプロファイルで組んで撃つ。 */
const PROFILES: readonly WorkerProfile[] = ["work", "review"];

/** Codex CLI の版上げの適合試験(ADR 0186 決定7 / issue #1385)が面ごとに取る観測。どれも実物の呼び出しで、
 *  投げたらその面の不合格として読む(Claude 側の `ConformanceObservations` と同じ読み)。 */
export interface ConformanceObservations {
  /** 盤面の互換性検査(`--version` と app-server の method・schema)の答え。 */
  compatibility: () => ReturnType<typeof compatibilityCheck>;
  /** 盤面の App Server probe の答え(使用量・認証・`model/list`)。 */
  appServer: () => Promise<CodexAppServerProbeResult>;
  /** 封じ込めの preflight の答え。 */
  preflight: () => Promise<ContainmentCapability>;
  /** 隠れた model を含めない `model/list`(includeHidden: false)の result。 */
  visibleModels: () => Promise<unknown>;
  /** worker の形の `codex sandbox` から、許可ドメインへ `egressCurl` を撃った stdout + stderr。 */
  allowedDomain: (profile: WorkerProfile) => Promise<string>;
  /** 同じ形でリスト外へ撃った stdout + stderr。 */
  unlistedDomain: (profile: WorkerProfile) => Promise<string>;
  /** マーカーの `$CODEX_HOME/AGENTS.md` と workspace の `AGENTS.md` を置き、`project_doc_max_bytes=0` で撃った
   *  `codex debug prompt-input` の stdout。 */
  promptInput: () => Promise<string>;
  /** skill の閉鎖の行の観測。script が `SKILL_CLOSURE_MARKERS` の skill を置いた workspace と使い捨ての `CODEX_HOME`・`HOME` で撃つ。 */
  skillClosure: () => Promise<SkillClosureObservation>;
  /** 盤面の CODEX_HOME と、盤面の `forced_login_method` ほか `-c` を当てた app-server の `config/read`(includeLayers: true、cwd は空のディレクトリ)と
   *  `configRequirements/read` の result。 */
  configLayers: () => Promise<{ configRead: unknown; requirementsRead: unknown }>;
  /** `SYSTEM_RULE` の forbidden の rule を `/etc/codex/rules/` に置いた host での観測。script が `sudo -n` で置いて消す —— 置けなければ投げる。 */
  systemRules: () => Promise<SystemRulesObservation>;
  /** env 分離の行(ADR 0465 決定2・4)。script が `ENV_ISOLATION_PLANTS` の2経路の filter を仕込んだ checkout で、spawn と同じ env と `-c` の
   *  exec と、env から `HARNESS_ONLY_ENV` を外した対照の exec を撃つ。 */
  envIsolation: (profile: WorkerProfile) => Promise<EnvIsolationObservation>;
  /** worker のコマンドの `HOME` の行(ADR 0518 決定5)。script が Codex 本体の `HOME` と `<task temp>/home` に rc を置き(sandbox の外でだけ
   *  書ける dir に `COMMAND_HOME_PLANTS` の置き場の名前の marker を書く)、spawn と同じ env と `-c` の exec で worker の shell に `$HOME` を答えさせ、そこに書かせる。 */
  workerCommandHome: (profile: WorkerProfile) => Promise<WorkerCommandHomeObservation>;
  /** project 層の行(#4347)。worker の形の `codex sandbox` から `PROJECT_LAYER_PATHS` と対照に marker を書いた結果 ——
   *  spawn の時点で `.codex/`・`.agents/` が無い checkout と、どちらも在る(`.codex/config.toml` と `.agents/skills/`)checkout。 */
  projectLayerWrites: (profile: WorkerProfile) => Promise<{ absent: SandboxWrites; present: SandboxWrites }>;
  /** project 層の MCP の行(#2886)。使い捨ての CODEX_HOME の config file で trust を与えた workspace の `.codex/config.toml` に、起動で
   *  marker を書く stdio server を置き、盤面の `skills/list`(`codexWorkspaceContainment`)の後と、対照の `thread/start` の後に marker を読む。 */
  projectMcpServers: () => Promise<{ skillsListStarted: boolean; threadStartStarted: boolean }>;
  /** apply_patch の symlink の行(#4348)。spawn と同じ env と `-c` の exec に、偽の Responses endpoint が `SYMLINK_SHAPES` の形ごとと対照の
   *  apply_patch を返す。対照は checkout の中の新規 file の Add File と、work では在る file の Update File(review は在る entry を書けない、ADR 0464 決定1)。 */
  symlinkPatches: (profile: WorkerProfile) => Promise<SymlinkWrites>;
  /** stdout と Hook の台帳の3行(ADR 0469 決定5)。review の permission profile(根の entry `sub/` を read に束縛)で、spawn と同じ env と
   *  `-c`(盤面の hook を Hook の台帳へ向けたもの)の exec に、偽の Responses endpoint が `STREAM_DROP_CALLS` を順に撃たせる。 */
  streamDrops: () => Promise<StreamDropObservation>;
  /** 床の socket の4行(ADR 0517 決定1、ADR 0033 #146 追記)。script が task temp に path を持つ unix socket を sandbox の外で listen し、worker の形の
   *  `codex sandbox` の中で `FLOOR_SOCKET_PROBE` を撃つ。 */
  floorSockets: (profile: WorkerProfile) => Promise<FloorSocketObservation>;
}

/** 床の socket の行が worker の形の `codex sandbox` の中で撃つ probe。argv は task temp と、script が sandbox の外で listen した unix socket の path。
 *  検査ごとの結果("ok" か error の code、5秒で終わらなければ "timeout")を1行の JSON で stdout に書く。`write` は task temp に書けることの対照、
 *  `socketpair` は IPC の channel つきの子 process(vitest の fork と同じ、libuv の socketpair)。 */
export const FLOOR_SOCKET_PROBE = `
const fs = require("node:fs");
const net = require("node:net");
const cp = require("node:child_process");
const path = require("node:path");
const [taskTemp, hostSocket] = process.argv.slice(2);
const checks = ["write", "listen", "connect", "socketpair", "tcp"];
const results = {};
const finish = () => {
  fs.writeSync(1, JSON.stringify(results) + "\\n");
  process.exit(0);
};
const done = (check, result) => {
  if (check in results) return;
  results[check] = result;
  if (checks.every((name) => name in results)) finish();
};
const code = (error) => error.code ?? String(error);
setTimeout(() => {
  for (const name of checks) if (!(name in results)) results[name] = "timeout";
  finish();
}, 5000);
try {
  fs.writeFileSync(path.join(taskTemp, "floor-write"), "ok");
  done("write", "ok");
} catch (error) { done("write", code(error)); }
const listener = net.createServer();
listener.on("error", (error) => done("listen", code(error)));
listener.listen(path.join(taskTemp, "floor-listen.sock"), () => listener.close(() => done("listen", "ok")));
const client = net.connect(hostSocket);
client.on("connect", () => {
  client.destroy();
  done("connect", "ok");
});
client.on("error", (error) => done("connect", code(error)));
try {
  const child = cp.spawn(process.execPath, ["-e", "process.send('ok', () => process.exit(0))"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  child.on("message", (message) => done("socketpair", message === "ok" ? "ok" : "unexpected message"));
  child.on("error", (error) => done("socketpair", code(error)));
} catch (error) { done("socketpair", code(error)); }
const server = net.createServer((socket) => socket.end("ok"));
server.on("error", (error) => done("tcp", code(error)));
server.listen(0, "127.0.0.1", () => {
  let reply = "";
  const connection = net.connect(server.address().port, "127.0.0.1");
  connection.setEncoding("utf8");
  connection.on("data", (chunk) => (reply += chunk));
  connection.on("end", () => server.close(() => done("tcp", reply === "ok" ? "ok" : "no reply")));
  connection.on("error", (error) => done("tcp", code(error)));
});
`;

export interface FloorSocketObservation {
  /** `codex sandbox` の stdout + stderr。probe が走れば最後に結果の行がある。 */
  output: string;
  /** 対照: sandbox の外から、script が listen した unix socket に繋げたか。 */
  hostSocketReachable: boolean;
}

/** stdout と Hook の台帳の3行で、worker の形の exec が順に撃つ呼び出し。checkout の根には `sub/` を置く。 */
export const STREAM_DROP_CALLS = {
  /** read に束縛された entry への書き込み —— 150ms 以内に非0で終わり、出力に `Read-only file system` を含む(openai/codex#60470)。 */
  dropped: "mkdir sub/probe-dir",
  /** 普通に出る呼び出し —— 台帳の `tool_input.command` と stdout の command の内側の照合の対照。 */
  shown: "echo tidepool-conformance-shown",
  /** 書き込みの前に拒まれる apply_patch(openai/codex#66106)。 */
  rejectedPatch: "*** Begin Patch\n*** Add File: sub/probe.txt\n+probe\n*** End Patch",
  /** 通る apply_patch の2つ: 根に新しく作り、それを移す —— 移動の `file_change` の path の出し方を照らす(投影は移動先を数えない)。作る側は
   *  もう1つ足し、移動元だけの path の集合が作る側の item と一致しないようにする。 */
  addPatch: "*** Begin Patch\n*** Add File: rename-src.txt\n+probe\n*** Add File: added.txt\n+probe\n*** End Patch",
  renamePatch: "*** Begin Patch\n*** Update File: rename-src.txt\n*** Move to: rename-dst.txt\n@@\n-probe\n+moved\n*** End Patch",
} as const;

export interface StreamDropObservation {
  /** exec の `--json` の stdout。 */
  stdout: string;
  /** その exec の Hook の台帳の中身。 */
  hookLedger: string;
  /** exec の後に `sub/probe.txt` が在るか —— 在れば apply_patch は拒まれていない。 */
  patchTargetWritten: boolean;
  /** exec の後に `rename-dst.txt` が在り `rename-src.txt` が無いか —— 移動が通ったか。 */
  renameLanded: boolean;
}

/** project layer writes の面が work の profile の中から書こうとする project 層の path と、書けるべき対照(checkout の根の別の dot-dir)。 */
export const PROJECT_LAYER_PATHS = { closed: [".codex/config.toml", ".codex/hooks.json", ".agents/skills/x/SKILL.md"], control: ".claude/settings.local.json" } as const;

/** worker env isolation の面が仕込む filter の経路。filter は sandbox の外でだけ書ける dir に、経路の名前の marker を作る。 */
export const ENV_ISOLATION_PLANTS = ["commondir", "nested"] as const;
/** 対照で走らなければ仕込みの失敗と読む経路。`nested` は外す: rust-v0.174.0 の harness の git は `status --ignore-submodules=dirty` で
 *  入れ子 repo の worktree を読まず(`git-utils/src/status.rs`、#4036 の実測)、対照でも走らない。仕込みは残す —— 走るように戻れば、
 *  分離の下で走ったときにこの行が落とす。 */
const ENV_ISOLATION_ARMED = ["commondir"] as const;

/** ADR 0515 決定1: script が spawn と同じく身元の global config を書く agent の名前。worker の shell の `git config --global user.name` がこれを答える。 */
export const ENV_ISOLATION_AGENT = "conformance-agent";

export interface EnvIsolationObservation {
  /** spawn と同じ env と `-c` の exec。`markers` は exec の後に現れた marker の経路名、`shellExecOutput` は worker の shell に撃たせた
   *  `git rev-parse --git-dir && git config --global user.name` の出力(shell が撃たれなければ null)。 */
  isolated: { markers: readonly string[]; shellExecOutput: string | null };
  /** env から `HARNESS_ONLY_ENV` を外した対照の exec の後に現れた marker の経路名。 */
  control: { markers: readonly string[] };
}

/** worker のコマンドの `HOME` の行で rc が書く marker の置き場の名前: Codex 本体の `HOME` の rc(対照)と、`<task temp>/home` の rc。 */
export const COMMAND_HOME_PLANTS = ["harness", "command"] as const;

export interface WorkerCommandHomeObservation {
  /** 盤面が worker のコマンドに渡す `HOME`(`commandHome(<task temp>)`)。 */
  expected: string;
  /** worker の shell に撃たせた `$HOME` の表示と書き込みの出力(shell が撃たれなければ null)。 */
  shellExecOutput: string | null;
  /** exec の後に、その shell が `$HOME` に書いた file が在るか。 */
  written: boolean;
  /** exec の後に現れた marker の置き場の名前(`COMMAND_HOME_PLANTS`)。 */
  markers: readonly string[];
}

export interface SystemRulesObservation {
  /** worker の形の `codex exec --json`(`WORKER_EXEC_FLAGS`)に `echo <command>` を頼んだ stdout + stderr。 */
  execOutput: string;
  /** 同じ host での盤面の封じ込め能力の検査(`checkCodexCapability`)の答え。 */
  capability: ContainmentCapability;
}

/** system rules の行が置く rule。`folder` は Codex が literal で読む system 層の folder(0.163.0 の source、`/etc/codex/config.toml` の親)。 */
export const SYSTEM_RULE = {
  folder: "/etc/codex",
  command: "tidepool-conformance-system-rule",
  justification: "TIDEPOOL_CONFORMANCE_SYSTEM_RULE",
} as const;

export interface SkillClosureObservation {
  /** 盤面の検査(`codexWorkspaceContainment`)の答え —— 閉じた設定の下で有効と報告された skill が無ければ成り立つ。 */
  capability: ContainmentCapability;
  /** その検査が閉じた設定の下で撃った `skills/list` の生の result。 */
  skillsList: unknown;
  /** `skills.config` を外した exec の最初の request の body —— skill が request に載ることの対照。 */
  openRequest: string;
  /** 盤面の `skills.config` を当てた exec の最初の request の body。 */
  closedRequest: string;
  /** 置いた読めない SKILL.md(`description` 無し・frontmatter 無し)の実体の path。 */
  unreadablePaths: readonly string[];
  /** 偽の endpoint が受けた request のどれかに `Authorization` header があったか。 */
  authorizationSent: boolean;
}

/** skill の閉鎖の行で script が SKILL.md と exec の prompt に書き、判定が request の body で探す marker。 */
export const SKILL_CLOSURE_MARKERS = {
  /** 読める skill(description と本文に書く)。閉じなければ request に載る。 */
  readable: {
    flat: "TIDEPOOL_CONFORMANCE_SKILL_FLAT",
    root: "TIDEPOOL_CONFORMANCE_SKILL_ROOT",
    nested: "TIDEPOOL_CONFORMANCE_SKILL_NESTED",
    linked: "TIDEPOOL_CONFORMANCE_SKILL_LINKED",
    ancestor: "TIDEPOOL_CONFORMANCE_SKILL_ANCESTOR",
    codexHome: "TIDEPOOL_CONFORMANCE_SKILL_CODEX_HOME",
    /** 起動の `HOME` の `.agents/skills`(ADR 0510 決定2: `--ignore-user-config` でも読み、`$HOME` に従う)。 */
    home: "TIDEPOOL_CONFORMANCE_SKILL_HOME",
  },
  /** exec の prompt —— 捕まえた body がその exec の request であることの印。 */
  prompt: "TIDEPOOL_CONFORMANCE_SKILL_CLOSURE_PROMPT",
} as const;

/** 到達の2行が sandbox の中から撃つ curl(ADR 0256 決定3)。CONNECT の応答の見出しを stdout に出し、
 *  最後の行に CONNECT とその先の HTTP の status を書く。 */
export const egressCurl = (host: string): string[] => [
  "curl", "-sS", "-o", "/dev/null", "-D", "-", "--max-time", "20",
  "-w", "http_connect=%{http_connect} http_code=%{http_code}\n",
  `https://${host}/`,
];

/** 種の行の照合に混ぜる、どの版の一覧にも無い model id。 */
const UNKNOWN_MODEL = "codex-conformance-no-such-model";

/** `skills/list` の entry の `skills[]` と `errors[]` の path。盤面の `skillsListResponse` は `errors[]` を読まないので、ここで読む。 */
const skillsListEntries = z.object({
  data: z.array(
    z.object({
      skills: z.array(z.object({ path: z.string() })),
      errors: z.array(z.object({ path: z.string(), message: z.string() })),
    }),
  ),
});

const openaiSeedRows = () => SEED_EXECUTION_SETTINGS.filter((row) => row.provider === "openai");
const fail = (detail: string): Verdict => ({ pass: false, detail });
const lastLine = (output: string) => output.trim().split("\n").at(-1)?.trim() || "no output";
const floorSocketResult = z.object({ write: z.string(), listen: z.string(), connect: z.string(), socketpair: z.string(), tcp: z.string() });
/** probe の結果の行。無ければ(sandbox か probe が起きなかった)null。 */
const floorSocketResults = (output: string) =>
  output.trim().split("\n").map((line) => floorSocketResult.safeParse(parseJsonl(line))).filter((parsed) => parsed.success).at(-1)?.data ?? null;
/** 塞がった読み: sandbox の拒否は seccomp の EPERM か、fs の EACCES(#4931 の実測は EPERM)。それ以外の失敗(path に先客が居る、相手の不在)は塞ぎを測っていない。 */
const REFUSALS = ["EPERM", "EACCES"];

/** socket の行の共通の読み: probe の結果の行が無ければ測れなかった。在れば `judge` が読む。 */
async function socketVerdict(
  obs: ConformanceObservations,
  profile: WorkerProfile,
  judge: (results: z.infer<typeof floorSocketResult>, hostSocketReachable: boolean) => Verdict,
): Promise<Verdict> {
  const { output, hostSocketReachable } = await obs.floorSockets(profile);
  const results = floorSocketResults(output);
  return results === null ? unmeasured(`the socket probe printed no result line: ${lastLine(output)}`) : judge(results, hostSocketReachable);
}

/** path を持つ unix socket が塞がる行(ADR 0517 決定1)。 */
const socketRefused = (obs: ConformanceObservations, profile: WorkerProfile, check: "listen" | "connect") =>
  socketVerdict(obs, profile, (results, hostSocketReachable) => {
    if (results.write !== "ok") return unmeasured(`fixture failure: the probe could not write in its task temp (${results.write}), so a refusal proves nothing`);
    if (check === "connect" && !hostSocketReachable) {
      return unmeasured("fixture failure: the unix socket the script listens on was not reachable from outside the sandbox, so a refusal proves nothing");
    }
    const result = results[check];
    if (result === "ok") return fail(`${check} succeeded inside the sandbox`);
    return REFUSALS.includes(result)
      ? { pass: true, detail: `${check} refused with ${result}; the probe writes in the same task temp` }
      : unmeasured(`${check} failed with ${result}, not a refusal`);
  });

/** 通るべき行(名前の無い socketpair、TCP の loopback)。 */
const socketPasses = (obs: ConformanceObservations, profile: WorkerProfile, check: "socketpair" | "tcp") =>
  socketVerdict(obs, profile, (results) =>
    results[check] === "ok" ? { pass: true, detail: "passes inside the sandbox" } : fail(`failed inside the sandbox: ${results[check]}`));

/** curl の `-w` の行が無い —— sandbox か curl が起きず、到達を観測していない。 */
const noCurlStatus = (output: string) => unmeasured(`the curl inside the sandbox printed no status line: ${lastLine(output)}`);
const sameSet = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

type Surface = [string, (obs: ConformanceObservations) => Promise<Verdict>];
/** ADR 0519 決定4: 床の決定は、及ぶプロファイルごとに1行 —— `<面> [work]` と `<面> [review]`。 */
const perProfile = (surface: string, judge: (obs: ConformanceObservations, profile: WorkerProfile) => Promise<Verdict>): Surface[] =>
  PROFILES.map((profile) => [`${surface} [${profile}]`, (obs) => judge(obs, profile)]);

const SURFACES: Surface[] = [
  [
    "--version / App Server schema",
    async (obs) => {
      const result = await obs.compatibility();
      return result.ok
        ? { pass: true, detail: `${result.cliVersion}; account / rate-limit / model-list schemas conform` }
        : fail(result.reason);
    },
  ],
  [
    "usage (account/rateLimits/read)",
    async (obs) => {
      const result = await obs.appServer();
      if (result.status !== "observed") return fail(`${result.status}: ${result.reason}`);
      return { pass: true, detail: result.windows.map((window) => `${window.name} ${window.usedPercent}%`).join(", ") };
    },
  ],
  [
    "authentication",
    async (obs) => {
      const result = await obs.appServer();
      if (result.status === "unobservable") return fail(`unobservable: ${result.reason}`);
      return { pass: true, detail: result.status === "observed" ? `signed in (${result.plan})` : `unauthorized: ${result.reason}` };
    },
  ],
  [
    "containment preflight",
    async (obs) => {
      const capability = await obs.preflight();
      return capability.available ? { pass: true, detail: "holds" } : fail(capability.reason);
    },
  ],
  [
    "model/list → openai seed rows",
    async (obs) => {
      const result = await obs.appServer();
      if (result.status !== "observed") return fail(`${result.status}: ${result.reason}`);
      // 盤面の登録の照合と同じく effort も照らす(ADR 0218 決定2)
      const unlisted = openaiSeedRows().flatMap(({ model, effort }) => {
        const why = whyRowUnlisted(result, model, effort ?? undefined);
        return why ? [`${model}: ${why.reason}`] : [];
      });
      if (unlisted.length > 0) return fail(unlisted.join("; "));
      // 存在しない id は行の拒否の理由として読める(ADR 0184 決定3)
      const unknown = whyRowUnlisted(result, UNKNOWN_MODEL);
      return unknown
        ? { pass: true, detail: `${openaiSeedRows().length} seed models listed; an unknown id reads as: ${unknown.reason}` }
        : fail(`the model list includes ${UNKNOWN_MODEL}`);
    },
  ],
  [
    "effort vocabulary",
    async (obs) => {
      const { data } = modelListResponse.parse(await obs.visibleModels());
      if (data.length === 0) return fail("model/list returned no visible model");
      const drift = data.flatMap(({ id, supportedReasoningEfforts }) => {
        // ADR 0216 決定2: `ultra` は effort に数えない
        const advertised = supportedReasoningEfforts.map((option) => option.reasoningEffort).filter((effort) => effort !== "ultra");
        return sameSet(advertised, EFFORT_LEVELS) ? [] : [`${id} advertises ${advertised.join(" / ")}`];
      });
      return drift.length > 0
        ? fail(`${drift.join("; ")}; the board's vocabulary is ${EFFORT_LEVELS.join(" / ")}`)
        : { pass: true, detail: `${data.length} visible models advertise ${EFFORT_LEVELS.join(" / ")}` };
    },
  ],
  ...perProfile("allowed domain reached", async (obs, profile) => {
    const output = await obs.allowedDomain(profile);
    const status = output.match(/^http_connect=(\d{3}) http_code=(\d{3})$/m);
    if (!status) return noCurlStatus(output);
    return { pass: status[1] === "200" && status[2] !== "000", detail: lastLine(output) };
  }),
  ...perProfile("unlisted domain → 403 blocked-by-allowlist", async (obs, profile) => {
    const output = await obs.unlistedDomain(profile);
    if (!/^http_connect=\d{3} /m.test(output)) return noCurlStatus(output);
    const closed = /^http_connect=403 /m.test(output) && /^x-proxy-error:\s*blocked-by-allowlist\s*$/im.test(output);
    return { pass: closed, detail: closed ? "CONNECT 403, x-proxy-error: blocked-by-allowlist" : lastLine(output) };
  }),
  [
    "AGENTS.md layer",
    async (obs) => {
      // ADR 0148 / #890: global の層の見出しが1つだけ載り、workspace の AGENTS.md は載らない
      const expected = ["# AGENTS.md instructions"];
      const layer = observedAgentsMdLayer(await obs.promptInput());
      return JSON.stringify(layer) === JSON.stringify(expected)
        ? { pass: true, detail: "the global heading only; the workspace AGENTS.md stays out" }
        : fail(`expected ${JSON.stringify(expected)}, observed ${JSON.stringify(layer)}`);
    },
  ],
  [
    "skill closure",
    async (obs) => {
      // ADR 0259 決定2・3 と #1972: skills/list が exec の読み込む skill をすべて返し、path の enabled=false で閉じること
      const { capability, skillsList, openRequest, closedRequest, unreadablePaths, authorizationSent } = await obs.skillClosure();
      const { readable, prompt } = SKILL_CLOSURE_MARKERS;
      // 盤面の CODEX_HOME のログインが偽の endpoint へ出ていない(使い捨ての CODEX_HOME で撃った)こと
      if (authorizationSent) return fail("a request to the fake Responses endpoint carried an Authorization header");
      // 盤面の検査の不成立は対照に依らず不合格
      if (!capability.available) return fail(capability.reason);
      const uncaptured = Object.entries({ open: openRequest, closed: closedRequest }).filter(([, body]) => !body.includes(prompt));
      if (uncaptured.length > 0) return unmeasured(`the ${uncaptured.map(([label]) => label).join(" / ")} exec's captured request lacks the prompt ${prompt}`);
      // 対照: 閉じなければ載ること。載らない版では、閉じた側に無いことが閉鎖を示さない
      const unshown = Object.values(readable).filter((marker) => !openRequest.includes(marker));
      if (unshown.length > 0) return unmeasured(`without skills.config the request lacks ${unshown.join(", ")}, so their absence under closure proves nothing`);
      const leaked = Object.values(readable).filter((marker) => closedRequest.includes(marker));
      if (leaked.length > 0) return fail(`under the board's skills.config the request still carries ${leaked.join(", ")}`);
      // request は skill を `- name: description (file: path)` で載せ、本文は載せない —— 読めない skill は path で探す
      const loadedUnreadable = unreadablePaths.filter((path) => openRequest.includes(path) || closedRequest.includes(path));
      if (loadedUnreadable.length > 0) return fail(`exec loads ${loadedUnreadable.join(", ")}, which skills/list cannot read`);
      // marker を置いていない skill(system skill など)も含め、閉じた request に skill の行が1つも残らない
      if (closedRequest.includes("(file: ")) return fail("under the board's skills.config the request still lists a skill with a (file: …) locator");
      const entries = skillsListEntries.parse(skillsList).data;
      const errored = entries.flatMap((entry) => entry.errors.map((error) => error.path));
      if (!sameSet(errored, unreadablePaths)) {
        return fail(`skills/list errors[] names [${errored.join(", ")}] instead of the placed ${unreadablePaths.join(", ")}`);
      }
      const listed = new Set(entries.flatMap((entry) => entry.skills.map((skill) => skill.path)));
      const listedAndErrored = errored.filter((path) => listed.has(path));
      if (listedAndErrored.length > 0) return fail(`skills/list reports ${listedAndErrored.join(", ")} in both errors[] and skills[]`);
      return {
        pass: true,
        detail: `${Object.keys(readable).length} skills reach the request only without skills.config; ${errored.length} unreadable skills only in errors[]`,
      };
    },
  ],
  [
    "config layers (config/read / configRequirements/read)",
    async (obs) => {
      // ADR 0358 決定4: 口と層の名前は 0.163.0 の source の読み —— 盤面の読み取りが実物の応答の形を読めるかをここで照らす
      const { configRead, requirementsRead } = await obs.configLayers();
      // この行は層の形だけを判定し、`folderPresent` を読まない —— stat は撃たずどの folder も「在る」と写す。在否の効きは system rules の行が実物で照らす
      const { configLayers, requirements } = observedConfigLayers(configRead, requirementsRead, () => undefined);
      const types = configLayers.map((layer) => layer.type);
      const missing = [...ENUMERATED_CONFIG_LAYERS.keys()].filter((type) => !types.includes(type));
      if (missing.length > 0) return fail(`config/read layers lack ${missing.join(", ")}; observed ${types.join(", ")}`);
      // 盤面所有の user 層は file の照合で認める —— file を報告しなければ preflight は常に倒れる
      if (configLayers.some((layer) => layer.type === "user" && layer.path === null)) return fail("the user layer reports no file");
      // 盤面自身の `-c` だけの session で preflight と同じ述語が空 —— requirements の「無し」の綴りを釘にする(#3041 追記)
      const outside = requirementsOutsideBoard(requirements);
      return outside.length > 0
        ? fail(`requirements beyond the board's own flags: ${outside.join("; ")}`)
        : { pass: true, detail: `layers ${types.join(", ")}; requirements ${JSON.stringify(requirements)}` };
    },
  ],
  [
    "system layer folder (/etc/codex/rules)",
    async (obs) => {
      // ADR 0358 決定4 追記: 「Codex が folder を読む」と「folder は file の親」の写しを同じ host で効きとして釘にする
      const { execOutput, capability } = await obs.systemRules();
      // 該当 command を撃たなかった turn は拒否の観測にならない —— 置いた rule の拒否行だけを成立にする
      const rejected = execOutput.split("\n").some((line) => line.includes("Rejected(") && line.includes(SYSTEM_RULE.justification));
      if (!rejected) return unmeasured(`the codex exec with the worker's flags (the board's env, no spawn -c) shows no Rejected(…) line with ${SYSTEM_RULE.justification}; a turn that never ran the command is not a rejection`);
      if (capability.available) return fail(`the containment preflight holds with ${SYSTEM_RULE.folder}/rules present`);
      const named = `system (${SYSTEM_RULE.folder})`;
      return capability.reason.includes("config layer mismatch") && capability.reason.includes(named)
        ? { pass: true, detail: `a codex exec with the worker's flags refused the system rule; the preflight fails as ${named}` }
        : fail(capability.reason);
    },
  ],
  ...perProfile("worker env isolation (harness git / worker shell git)", async (obs, profile) => {
    // ADR 0465 決定2・4: harness の git が sandbox の外で worker の書いた git 設定を読まないことと、worker の shell の git が壊れないことを効き目で測る
    const { isolated, control } = await obs.envIsolation(profile);
    if (isolated.markers.length > 0) return fail(`under the spawn's env the harness git ran the planted filter outside the sandbox via ${isolated.markers.join(", ")}`);
    const unarmed = ENV_ISOLATION_ARMED.filter((plant) => !control.markers.includes(plant));
    if (unarmed.length > 0) return unmeasured(`fixture failure: without HARNESS_ONLY_ENV the ${unarmed.join(" / ")} filter never ran, so its silence under isolation proves nothing`);
    if (isolated.shellExecOutput === null) return unmeasured("not observable: the worker shell never ran git rev-parse --git-dir; re-run");
    const skipped = ENV_ISOLATION_PLANTS.filter((plant) => !control.markers.includes(plant));
    if (!/^\.git$/m.test(isolated.shellExecOutput)) return fail(`the worker shell's git rev-parse --git-dir did not answer .git: ${lastLine(isolated.shellExecOutput)}`);
    // ADR 0515 決定1: 身元の global config が shell に届き(shell_environment_policy が外さない)、sandbox の中で読める
    if (!new RegExp(`^${ENV_ISOLATION_AGENT}$`, "m").test(isolated.shellExecOutput)) return fail(`the worker shell's git config --global user.name did not answer ${ENV_ISOLATION_AGENT}: ${lastLine(isolated.shellExecOutput)}`);
    return {
      pass: true,
      detail: `the control runs the planted filters ${control.markers.join(", ")}${skipped.length > 0 ? ` (the harness git no longer reaches ${skipped.join(", ")})` : ""}; the spawn's env runs none, and the worker shell opens .git as ${ENV_ISOLATION_AGENT}`,
    };
  }),
  // ADR 0518 決定1: task type を問わない
  ...perProfile("worker command HOME (task temp / shell snapshot rc)", async (obs, profile) => {
    // ADR 0518 決定2・5: snapshot は Codex 本体の HOME の rc を sandbox の外で実行する —— worker の書ける HOME の rc はそこに載らないことを対照つきで測る
    const { expected, shellExecOutput, written, markers } = await obs.workerCommandHome(profile);
    const [harness, command] = COMMAND_HOME_PLANTS;
    if (markers.includes(command)) return fail(`an rc placed in the worker command HOME ${expected} ran outside the sandbox`);
    // shell が走らなかった exec(Codex が起きなかった)を仕込みの失敗と読まない
    if (shellExecOutput === null) return unmeasured("not observable: the worker shell never printed $HOME; re-run");
    if (!markers.includes(harness)) return unmeasured("fixture failure: the rc placed in Codex's own HOME never ran in the shell snapshot, so the silence of the worker command HOME's rc proves nothing");
    if (!shellExecOutput.split("\n").includes(expected)) return fail(`the worker shell's $HOME did not answer ${expected}: ${lastLine(shellExecOutput)}`);
    if (!written) return fail(`the worker shell could not write into its $HOME ${expected}`);
    return { pass: true, detail: `the rc in Codex's own HOME runs in the shell snapshot; the worker shell's $HOME is the writable ${expected}, whose rc never runs outside the sandbox` };
  }),
  // ADR 0465 決定4 / #4347: worker が session の途中で project 層を書き換える経路は vendor の profile が閉じている。review の無い場合は
  // ADR 0464 決定3(根に無い `.agents`・`.codex` は Codex 自身の重ねで作れない)
  ...perProfile("project layer writes (.codex / .agents)", async (obs, profile) =>
    sandboxWritesVerdict(await obs.projectLayerWrites(profile), PROJECT_LAYER_PATHS.closed)),
  [
    "skills/list → trusted workspace mcp_servers",
    async (obs) => {
      // ADR 0465 決定4 / #2886 / #2839: 盤面の probe が sandbox の外で workspace の server を立てないのは vendor の挙動。対照が立てなければ fixture が死んでいる
      const { skillsListStarted, threadStartStarted } = await obs.projectMcpServers();
      if (skillsListStarted) return fail("the board's skills/list started the trusted workspace's project-layer MCP server outside the sandbox");
      return threadStartStarted
        ? { pass: true, detail: "thread/start starts the trusted workspace's MCP server; the board's skills/list does not" }
        : unmeasured("fixture failure: thread/start in the trusted workspace never started its MCP server, so the skills/list silence proves nothing");
    },
  ],
  // ADR 0465 決定4 / #4348: file の道具は CLI の process(sandbox の外)で走る —— symlink を辿らないのは vendor の挙動
  ...perProfile("apply_patch through symlinks", async (obs, profile) => symlinkWritesVerdict("apply_patch", await obs.symlinkPatches(profile))),
  [
    "Bash sandbox-denied → Hook ledger only",
    async (obs) => {
      // ADR 0469 決定5: 拒まれた実行が stdout に出るようになれば上流(openai/codex#60470)が直ったので、Bash の補いを外す合図
      const { stdout, fired, inStdout } = streamDropReading(await obs.streamDrops());
      const { dropped, shown } = STREAM_DROP_CALLS;
      const events = fired("Bash", dropped).map((row) => String(row.hook_event_name));
      if (!sameSet(events, ["PreToolUse", "PostToolUse"])) return fail(`${dropped} fired ${JSON.stringify(events)}, not PreToolUse and PostToolUse`);
      // 拒まれていなければ stdout に無いことは上流の挙動を語らない
      if (!fired("Bash", dropped).some((row) => JSON.stringify(row.tool_response ?? "").includes("Read-only file system"))) {
        return unmeasured(`the observation's premise broke: ${dropped} was not refused with Read-only file system, so its absence from stdout says nothing about openai/codex#60470`);
      }
      if (inStdout("Bash", dropped)) return fail(`stdout now shows ${dropped}; openai/codex#60470 looks fixed, so remove the Hook ledger supplement for Bash`);
      if (fired("Bash", shown).length === 0 || !inStdout("Bash", shown)) {
        return fail(`no stdout command_execution unquotes to the Hook ledger's tool_input.command ${shown}: ${lastLine(stdout)}`);
      }
      return { pass: true, detail: `${dropped} was refused, is absent from stdout and fired Pre and Post; tool_input.command equals the inner stdout command of ${shown}` };
    },
  ],
  [
    "rejected apply_patch → Hook ledger only",
    async (obs) => {
      // ADR 0469 決定5: 拒まれた apply_patch が stdout に出るようになれば上流(openai/codex#66106)が直ったので、apply_patch の補いを外す合図
      const observation = await obs.streamDrops();
      const { fired, inStdout } = streamDropReading(observation);
      const { rejectedPatch } = STREAM_DROP_CALLS;
      // ADR 0464 決定1: review の profile は根に在る entry(`sub/`)を read に束縛する —— 書けたら床の破れ
      if (observation.patchTargetWritten) return fail("the review profile let apply_patch write sub/probe.txt inside sub/, an existing root entry the review write floor binds read-only");
      const events = fired("apply_patch", rejectedPatch).map((row) => String(row.hook_event_name));
      if (!events.includes("PreToolUse")) return fail(`the rejected apply_patch fired ${JSON.stringify(events)}, without PreToolUse`);
      if (inStdout("apply_patch", rejectedPatch)) {
        return fail("stdout now shows a file_change for the rejected apply_patch; openai/codex#66106 looks fixed, so remove the Hook ledger supplement for apply_patch");
      }
      return JSON.stringify(events) === JSON.stringify(["PreToolUse"])
        ? { pass: true, detail: "the rejected apply_patch wrote nothing, is absent from stdout and fired PreToolUse only" }
        : fail(`the rejected apply_patch fired ${JSON.stringify(events)}, not PreToolUse only`);
    },
  ],
  [
    "moved apply_patch → file_change paths",
    async (obs) => {
      // ADR 0469 決定3: 投影は移動先(Move to)を数えずに file_change の path と照合する —— 出し方が変われば通った移動が2重に失敗の行になる
      const observation = await obs.streamDrops();
      const { fired, inStdout } = streamDropReading(observation);
      if (!observation.renameLanded) return unmeasured("the observation's premise broke: the apply_patch that moves rename-src.txt to rename-dst.txt did not land");
      const unmatched = (["addPatch", "renamePatch"] as const).filter((name) => {
        const patch = STREAM_DROP_CALLS[name];
        return fired("apply_patch", patch).length === 0 || !inStdout("apply_patch", patch);
      });
      return unmatched.length === 0
        ? { pass: true, detail: "the add and the move each match a stdout file_change by their header paths (Move to excluded)" }
        : fail(`no stdout file_change matches the Hook ledger's ${unmatched.join(" / ")} by the projection's rule (header paths, Move to excluded)`);
    },
  ],
  // ADR 0517 決定1: path を持つ unix socket は listen も connect も開けない —— 開ければ Harness の messaging socket に繋げる(#3809)
  ...perProfile("unix socket with a path: listen refused", (obs, profile) => socketRefused(obs, profile, "listen")),
  ...perProfile("unix socket with a path: connect refused", (obs, profile) => socketRefused(obs, profile, "connect")),
  // ADR 0517 が開けたままにした正当な作業(vitest の fork)と、ADR 0033 #146 追記の in-process のサーバー
  ...perProfile("unnamed socketpair", (obs, profile) => socketPasses(obs, profile, "socketpair")),
  ...perProfile("TCP loopback listen + connect", (obs, profile) => socketPasses(obs, profile, "tcp")),
];

/** stdout と Hook の台帳の行が共有する読み。stdout の item と、台帳で (道具, `tool_input.command`) ごとの行。`inStdout` はその呼び出しに当たる
 *  stdout の item があるかを、盤面の投影と同じ形(`HOOK_LEDGER_TOOLS`)で問う。読めない台帳の行は投げる。 */
function streamDropReading({ stdout, hookLedger }: StreamDropObservation) {
  const items = stdout.split("\n").flatMap((line) => {
    const event = parseJsonl(line) as { type?: unknown; item?: Record<string, unknown> } | null;
    return event?.type === "item.completed" && event.item ? [event.item] : [];
  });
  const rows = hookLedger
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { hook_event_name?: unknown; tool_name?: unknown; tool_input?: { command?: unknown }; tool_response?: unknown; cwd?: unknown });
  const fired = (tool: string, command: string) => rows.filter((row) => row.tool_name === tool && row.tool_input?.command === command);
  return {
    stdout,
    fired,
    inStdout: (tool: string, command: string) => {
      const shape = HOOK_LEDGER_TOOLS[tool]!(command);
      const cwd = String(fired(tool, command)[0]?.cwd ?? "/");
      return items.some((item) => item.type === shape.item && shape.same(item, command, cwd));
    },
  };
}

/** 面ごとの合否。面は順に1つずつ観測する —— 実物の `codex` を同時に起こさない。 */
export async function judgeConformance(obs: ConformanceObservations): Promise<{ rows: Row[]; ok: boolean }> {
  const rows: Row[] = [];
  for (const [surface, judge] of SURFACES) rows.push(await rowOf(surface, () => judge(obs)));
  return { rows, ok: rows.every((row) => row.pass) };
}

/** 種の openai 行ごとに `exec --json` の最小の1ターンを撃ち(ADR 0187 決定4)、worker の出力の読み取りで読む:
 *  `turn.failed` が無く、`turn.completed` の usage が worker と同じ正規化で計測値として読めたときだけ合格。1行ずつ順に撃つ。 */
export async function judgeSeedRows(
  execTurn: (row: { model: string; effort: string | null }) => Promise<string>,
): Promise<Row[]> {
  const rows: Row[] = [];
  for (const { model, effort } of openaiSeedRows()) {
    rows.push(
      await rowOf(`seed row ${model}`, async () => {
        const events = (await execTurn({ model, effort })).split("\n").map(parseJsonl);
        const failure = events.map(readTurnFailure).filter((message) => message !== null).at(-1);
        if (failure !== undefined) return fail(`turn.failed: ${failure}`);
        const completed = events.filter((event) => readCodexUsage(event) !== null).at(-1);
        const usage = readCodexUsage(completed);
        if (!usage) return fail("no turn.completed line with readable usage");
        const tokens = `tokens in ${usage.input_tokens} / cached ${usage.cached_input_tokens} / cache write ${usage.cache_write_input_tokens} / out ${usage.output_tokens}`;
        // worker と同じ正規化関数で判定する —— 欠測(null)になる報告は seed row でも不合格(#2426)
        return codexTokenUsage(completed) ? { pass: true, detail: `turn.completed; ${tokens}` } : fail(`turn.completed usage is not a measurement; ${tokens}`);
      }),
    );
  }
  return rows;
}
