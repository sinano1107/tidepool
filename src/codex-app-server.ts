import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type BoardCall, type InArea, NO_PLACE_IN_AREA, readOutput } from "./board-call.js";
import { cliAuthStop } from "./cli-auth.js";
import type { ContainmentCapability } from "./containment.js";
import type { ResourceStop } from "./events.js";
import { QUIETLY, settleFailure, tryRead, tryReadAsync } from "./unattended-failure.js";
import { NoAnswerError, versionAnswer } from "./unobserved.js";
import { workerBaseEnv } from "./worker.js";

export const CODEX_APP_SERVER_VERSION = "codex-cli 0.174.0";

export interface CodexCliCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type CodexCliCommand = (
  executable: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    input?: string;
    /** 真になった時点で stdin を閉じる。省略時は input を書いたら即 EOF。 */
    until?: (stdout: string) => boolean;
  },
) => Promise<CodexCliCommandResult>;

export interface ProviderUsageWindow {
  name: string;
  model: string | null;
  usedPercent: number;
  durationMs: number;
  resetsAt: string;
}

export type CodexAppServerProbeResult =
  | {
      status: "observed";
      provider: "openai";
      cliVersion: string;
      plan: string;
      windows: ProviderUsageWindow[];
      /** `model/list`(includeHidden: true)の id → その model が広告する effort(`supportedReasoningEfforts`)。
       *  表の openai の行の照合に使う(ADR 0184 決定3 / ADR 0218 決定2)。 */
      models: Map<string, string[]>;
    }
  | {
      status: "unauthorized" | "unobservable";
      provider: "openai";
      cliVersion: string | null;
      reason: string;
    };

/** ADR 0348 決定1: probe の資源の帰結は観測点を問わず1つ。登録は各観測点が持つ。 */
export function codexProbeStop(result: CodexAppServerProbeResult): ResourceStop | undefined {
  return result.status === "unauthorized" ? cliAuthStop("openai", result.reason) : undefined;
}

export type CodexAppServerProbe = (now: () => Date) => Promise<CodexAppServerProbeResult>;

/** 一覧に無い行の理由(ADR 0184 決定3・5)。登録と回答の拒否が同じ観測を同じ文で言う。原因は断言しない(決定1)。 */
const unlistedModelReason = (cliVersion: string) =>
  `the Codex App Server model list (${cliVersion}, hidden models included) does not include this model id`;

/** 一覧にある model が行の effort を広告しない理由(ADR 0218 決定2)。登録と回答の拒否が同じ文で言う。 */
const unadvertisedEffortReason = (cliVersion: string, effort: string) =>
  `the Codex App Server model list (${cliVersion}, hidden models included) does not advertise effort ${effort} for this model id`;

/** 行を一覧と照合する(ADR 0184 決定3 / ADR 0218 決定2): model が一覧に無ければ `model`、あって effort が広告されて
 *  いなければ `effort`、走れるなら null。effort を渡さなければ model だけを照合する。観測と回答の読み直しが同じ1本を通る。 */
export function whyRowUnlisted(
  observed: { cliVersion: string; models: Map<string, string[]> },
  model: string,
  effort?: string,
): { unit: "model" | "effort"; reason: string } | null {
  const efforts = observed.models.get(model);
  if (!efforts) return { unit: "model", reason: unlistedModelReason(observed.cliVersion) };
  if (effort !== undefined && !efforts.includes(effort)) {
    return { unit: "effort", reason: unadvertisedEffortReason(observed.cliVersion, effort) };
  }
  return null;
}

const PLAN_VALUES = [
  "free",
  "go",
  "plus",
  "pro",
  "prolite",
  "promax",
  "team",
  "self_serve_business_prolite",
  "self_serve_business_usage_based",
  "business",
  "ent26",
  "enterprise_cbp_automation",
  "enterprise_cbp_usage_based",
  "enterprise",
  "edu",
  "edu_plus",
  "edu_pro",
  "sci",
  "sci_plus",
  "unknown",
] as const;

const accountResponse = z.object({
  account: z.discriminatedUnion("type", [
    z.object({ type: z.literal("apiKey") }).strict(),
    // `workspaceName` は 0.173.0 で増えた(#4036 の実測、0.174.0 で null)
    z.object({
      type: z.literal("chatgpt"),
      email: z.string().nullable(),
      planType: z.enum(PLAN_VALUES),
      workspaceName: z.string().nullable().optional(),
    }).strict(),
    z.object({ type: z.literal("amazonBedrock"), usesCodexManagedCredentials: z.boolean().optional() }).strict(),
  ]).nullable().optional(),
  requiresOpenaiAuth: z.boolean(),
});

const rateWindow = z.object({
  usedPercent: z.number().int().min(0).max(100),
  windowDurationMins: z.number().int().positive().nullable(),
  resetsAt: z.number().int().positive().nullable(),
});

const rateLimitSnapshot = z.object({
  credits: z.unknown().nullable().optional(),
  individualLimit: z.unknown().nullable().optional(),
  limitId: z.string(),
  limitName: z.string().nullable().optional(),
  planType: z.enum(PLAN_VALUES),
  primary: rateWindow.nullable().optional(),
  rateLimitReachedType: z.unknown().nullable().optional(),
  secondary: rateWindow.nullable().optional(),
  spendControlReached: z.boolean().nullable().optional(),
});

const rateLimitsResponse = z.object({
  rateLimitResetCredits: z.unknown().nullable().optional(),
  rateLimits: rateLimitSnapshot,
  rateLimitsByLimitId: z.record(z.string(), rateLimitSnapshot).nullable().optional(),
});

// ページの続きは読まない —— 続きがあれば一覧は不完全で、照合すると走る行を外しうる
export const modelListResponse = z.object({
  data: z.array(z.object({ id: z.string(), supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })) })),
  nextCursor: z.null().optional(),
});

const initializeResponse = z.object({
  userAgent: z.string(),
  platformFamily: z.string(),
  platformOs: z.string(),
  codexHome: z.string(),
});

// 使用量と認証を読む App Server probe の上限(値は据え置き)—— 応答は数秒で揃い、揃った
// 時点で stdin を閉じて返る。
export const CODEX_APP_SERVER_LIMIT_MS = 15_000;

/** `CodexCliCommand` の本番の実装: 1回を Board call の口に通す(ADR 0136 決定2)。
 *
 *  App Server は EOF で打ち切り、flush できた分しか返さない(#706)。述語を渡した呼び手
 *  だけ、待ちたい応答が揃うまで stdin を開けたままにする。口が答えを返さなかったときは
 *  exit code の無い失敗に写す —— 呼び手の `commandFailure` がそれを観測不能に倒す。 */
export const codexCommandThrough =
  (call: BoardCall, kind: string, limitMs: number): CodexCliCommand =>
  async (executable, args, options) =>
    // 呼び出しごとの空の cwd(ADR 0206): 盤面を起動した checkout の `.codex` を project 層として読ませない
    (await call.inArea("tidepool-codex-app-server-", (cwd) =>
      call({ kind, harness: "codex", command: executable, args, cwd, env: options.env, limitMs, ...(options.until ? { stdin: "pipe" as const } : { input: options.input ?? "" }) }, (proc) => {
        const read = readOutput(proc);
        if (!options.until) return read;
        const stdin = proc.stdin!;
        // 読まずに exit した process への書き込み(EPIPE)で盤面を落とさない —— 失敗は exit code が言う
        stdin.on("error", (err) => settleFailure("quietHand", err, QUIETLY));
        const until = options.until;
        let open = true;
        let seen = "";
        proc.stdout.on("data", (chunk: string) => {
          seen += chunk;
          if (open && until(seen)) {
            open = false;
            stdin.end();
          }
        });
        stdin.write(options.input ?? "");
        return read;
      }),
    )) ?? { exitCode: null, stdout: "", stderr: `the ${kind} Board call did not complete (limit, spawn failure, or no container)` };

/** openai の資格情報の不在(ADR 0116 決定4): Codex の login 未実施 = codexHome 配下に
 *  `auth.json` が無い。存否だけを読み、中身は読まない(ADR 0098 決定5)。 */
export function codexLoginAbsence(codexHome: string): string | undefined {
  const path = join(codexHome, "auth.json");
  return existsSync(path) ? undefined : `no Codex login: ${path} is absent`;
}

/** Codex の起動の2つの home —— 盤面の `CODEX_HOME` と、その起動の `HOME`(ADR 0510 決定2)。取り違えが型で通らないよう名前で渡す。 */
export type CodexHomes = { codexHome: string; home: string };

/** Codex の Board call の env(ADR 0358 決定2): worker と同じ土台に盤面の CODEX_HOME とその起動の `HOME`(ADR 0510 決定2)だけを載せる ——
 *  API key は列挙に無いので届かない(ADR 0098)。task を持たないので temp は渡さない —— `TMPDIR` は Board call の口が worker の区画に作る。 */
export function probeEnv({ codexHome, home }: CodexHomes): NodeJS.ProcessEnv {
  return { ...workerBaseEnv(), HOME: home, CODEX_HOME: codexHome };
}

function commandFailure(result: CodexCliCommandResult): string | null {
  return result.exitCode === 0 ? null : result.stderr.trim() || `Codex exited ${result.exitCode}`;
}

function requestSchema(schema: any, method: string): any | undefined {
  return schema.oneOf?.find((entry: any) => entry?.properties?.method?.enum?.[0] === method);
}

function references(schema: any, name: string): boolean {
  return schema?.$ref === `#/definitions/${name}` ||
    schema?.allOf?.some((entry: any) => references(entry, name)) ||
    schema?.anyOf?.some((entry: any) => references(entry, name));
}

// 盤面は `params: null` を送る —— 検査するのはその要求がまだ通ること(0.163.0 の形は object か null の anyOf)
const admitsNull = (schema: any): boolean => !!schema?.anyOf?.some((entry: any) => entry?.type === "null");

function schemasConform(requests: any, account: any, rateLimits: any, modelList: any): boolean {
  const accountRequest = requestSchema(requests, "account/read");
  const rateRequest = requestSchema(requests, "account/rateLimits/read");
  const modelListRequest = requestSchema(requests, "model/list");
  const model = modelList.definitions?.Model;
  const chatgpt = account.definitions?.Account?.oneOf?.find(
    (entry: any) => entry?.properties?.type?.enum?.[0] === "chatgpt",
  );
  const snapshot = rateLimits.definitions?.RateLimitSnapshot;
  const window = rateLimits.definitions?.RateLimitWindow;
  return !!(
    accountRequest?.required?.includes("params") &&
    admitsNull(rateRequest?.properties?.params) &&
    account.title === "GetAccountResponse" &&
    account.required?.includes("requiresOpenaiAuth") &&
    account.properties?.requiresOpenaiAuth?.type === "boolean" &&
    chatgpt?.required?.includes("planType") &&
    JSON.stringify(account.definitions?.PlanType?.enum) === JSON.stringify(PLAN_VALUES) &&
    rateLimits.title === "GetAccountRateLimitsResponse" &&
    rateLimits.required?.includes("rateLimits") &&
    references(rateLimits.properties?.rateLimits, "RateLimitSnapshot") &&
    snapshot?.properties?.limitId?.type?.includes("string") &&
    snapshot?.properties?.planType !== undefined &&
    references(snapshot?.properties?.primary, "RateLimitWindow") &&
    references(snapshot?.properties?.secondary, "RateLimitWindow") &&
    window?.required?.includes("usedPercent") &&
    window?.properties?.usedPercent?.type === "integer" &&
    window?.properties?.windowDurationMins?.type?.includes("integer") &&
    window?.properties?.resetsAt?.type?.includes("integer") &&
    modelListRequest?.required?.includes("params") &&
    references(modelListRequest?.properties?.params, "ModelListParams") &&
    requests.definitions?.ModelListParams?.properties?.includeHidden?.type?.includes("boolean") &&
    modelList.title === "ModelListResponse" &&
    modelList.required?.includes("data") &&
    references(modelList.properties?.data?.items, "Model") &&
    modelList.properties?.nextCursor?.type?.includes("string") &&
    model?.required?.includes("id") &&
    model?.properties?.id?.type === "string" &&
    model?.required?.includes("supportedReasoningEfforts") &&
    references(model?.properties?.supportedReasoningEfforts?.items, "ReasoningEffortOption") &&
    modelList.definitions?.ReasoningEffortOption?.required?.includes("reasoningEffort")
  );
}

/** Codex CLI の版の照合(ADR 0186 決定3 / ADR 0098 決定4): trim 済みの版と固定の版(既定 `CODEX_APP_SERVER_VERSION`)の
 *  完全一致。一致すれば null、外れれば理由。null の観測は版が読めなかったことを表す。 */
function codexVersionMismatch(observed: string | null, pinned = CODEX_APP_SERVER_VERSION): string | null {
  return observed === pinned ? null : `expected ${pinned}, observed ${observed ?? "unavailable"}`;
}

/** Board call の口の門が使う版の照合(ADR 0186 決定3)。版を読めなければ、観測不能か不成立かもここが答える(ADR 0537 決定8 と追記 #5522)。 */
export async function checkCodexCliVersion(readVersion: () => Promise<string>): Promise<ContainmentCapability> {
  const read = versionAnswer("codex --version", await tryReadAsync("harnessCliVersion", readVersion));
  if (!read.ok) {
    const unread = "the board could not read this host's Codex CLI version";
    return read.reason instanceof NoAnswerError
      ? { available: false, unobservable: true, reason: `${unread}: ${read.reason.message}` }
      : { available: false, reason: `${unread}: ${String(read.reason)}` };
  }
  const mismatch = codexVersionMismatch(read.value);
  return mismatch === null ? { available: true } : { available: false, reason: mismatch };
}

/** 版と生成 schema の互換性検査(ADR 0098 決定4)。`pinnedVersion` は版の照合の差し替え口で、渡すのは版上げの
 *  適合試験だけ —— 試す版を渡して版の照合を外し、schema の照合は残す(#1385)。一致した版が観測した版である。 */
export async function compatibilityCheck(options: CompatibilityOptions): Promise<CompatibilityResult> {
  const { inArea, codexHome } = options;
  // ADR 0510 決定2: task を持たない Codex の起動の `HOME` は空
  const checked = await inArea(EMPTY_HOME_PREFIX, (home) =>
    inArea("tidepool-codex-schema-", (schemaDir) => checkCompatibility(options, probeEnv({ codexHome, home }), schemaDir)),
  );
  return checked ?? { ok: false, cliVersion: null, reason: `the App Server compatibility check did not run: ${NO_PLACE_IN_AREA}` };
}

const EMPTY_HOME_PREFIX = "tidepool-codex-home-";

type CompatibilityOptions = { executable: string; codexHome: string; command: CodexCliCommand; inArea: InArea; pinnedVersion?: string };
type CompatibilityResult = { ok: true; cliVersion: string } | { ok: false; cliVersion: string | null; reason: string };

async function checkCompatibility(options: CompatibilityOptions, env: NodeJS.ProcessEnv, schemaDir: string): Promise<CompatibilityResult> {
  const { executable, command, pinnedVersion = CODEX_APP_SERVER_VERSION } = options;
  const versionRead = await tryReadAsync("codexConformance", () => command(executable, ["--version"], { env }));
  if (!versionRead.ok) return { ok: false, cliVersion: null, reason: `version check failed: ${String(versionRead.reason)}` };
  const version = versionRead.value.exitCode === 0 ? versionRead.value.stdout.trim() : null;
  const mismatch = codexVersionMismatch(version, pinnedVersion);
  if (mismatch !== null) return { ok: false, cliVersion: version, reason: mismatch };
  const inspected = await tryReadAsync("codexConformance", async (): Promise<CompatibilityResult> => {
    const generated = await command(
      executable,
      ["app-server", "generate-json-schema", "--out", schemaDir],
      { env },
    );
    const failed = commandFailure(generated);
    if (failed) return { ok: false, cliVersion: version, reason: `schema generation failed: ${failed}` };
    const requests = JSON.parse(readFileSync(join(schemaDir, "ClientRequest.json"), "utf8"));
    const account = JSON.parse(readFileSync(join(schemaDir, "v2", "GetAccountResponse.json"), "utf8"));
    const rateLimits = JSON.parse(
      readFileSync(join(schemaDir, "v2", "GetAccountRateLimitsResponse.json"), "utf8"),
    );
    const modelList = JSON.parse(readFileSync(join(schemaDir, "v2", "ModelListResponse.json"), "utf8"));
    if (!schemasConform(requests, account, rateLimits, modelList)) {
      return { ok: false, cliVersion: version, reason: "required App Server method or response schema drifted" };
    }
    return { ok: true, cliVersion: pinnedVersion };
  });
  return inspected.ok ? inspected.value : { ok: false, cliVersion: version, reason: `could not inspect generated schema: ${String(inspected.reason)}` };
}

/** error 行は id ごとに保たれる —— どの要求が失敗したかで答えが変わる(ADR 0127 決定2)。 */
type JsonRpcOutcome = { result: unknown } | { error: string };

function parseResponses(stdout: string): Map<number, JsonRpcOutcome> {
  const responses = new Map<number, JsonRpcOutcome>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const message = JSON.parse(line) as { id?: unknown; result?: unknown; error?: { message?: unknown } };
    if (typeof message.id !== "number") continue; // 通知(id の無い行)は読み飛ばす
    responses.set(
      message.id,
      message.error === undefined
        ? { result: message.result }
        : { error: typeof message.error.message === "string" ? message.error.message : JSON.stringify(message.error) },
    );
  }
  return responses;
}

/** 失敗した要求は理由ごと投げる —— どの id が無言だったかが reason から読めるようにする。 */
function resultOf(responses: Map<number, JsonRpcOutcome>, id: number, method: string): unknown {
  const outcome = responses.get(id);
  if (!outcome) throw new NoAnswerError(`${method} returned no response`);
  if ("error" in outcome) throw new Error(`${method} failed: ${outcome.error}`);
  return outcome.result;
}

/** 待っている id の応答が出揃ったか。chunk 境界は JSON の途中に落ちるので、完結した行だけを読む。 */
export function respondedTo(ids: readonly number[]): (stdout: string) => boolean {
  return (stdout) => {
    try {
      const responses = parseResponses(stdout.slice(0, stdout.lastIndexOf("\n") + 1));
      return ids.every((id) => responses.has(id));
    } catch {
      return false;
    }
  };
}

/** app-server への1往復。`initialize` → `initialized` を前置きし、渡した要求の結果を同じ並びで返す。
 *  stdin は応答が揃うまで開けたままにする —— EOF で打ち切ると応答は来ない(#706)。
 *  使用量 probe はこれを通さない: あちらは id ごとの error 行を読み分ける(ADR 0127 決定2)。 */
export async function callAppServer(
  command: CodexCliCommand,
  executable: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  requests: ReadonlyArray<{ method: string; params: unknown }>,
): Promise<unknown[]> {
  const ids = requests.map((_, index) => index + 2);
  const input = [
    {
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "tidepool", version: "0.0.0" }, capabilities: {} },
    },
    { method: "initialized" },
    ...requests.map((request, index) => ({ id: ids[index], ...request })),
  ].map((request) => JSON.stringify(request)).join("\n") + "\n";
  const observed = await command(executable, ["app-server", ...args], {
    env,
    input,
    until: respondedTo([1, ...ids]),
  });
  const failed = commandFailure(observed);
  // ADR 0537 決定2: exit code の無い失敗は、口が答えを返さなかったか signal での終了 —— 設定の拒否は exit code を持つ
  if (failed) throw new (observed.exitCode === null ? NoAnswerError : Error)(`app-server call failed: ${failed}`);
  const responses = parseResponses(observed.stdout);
  // 要求の無い起動(review の設定の検査)では、この答えだけが App Server の応答である(ADR 0537 決定2)
  resultOf(responses, 1, "initialize");
  return requests.map((request, index) => resultOf(responses, ids[index]!, request.method));
}

function normalizeWindow(
  name: string,
  model: string | null,
  value: z.infer<typeof rateWindow> | null | undefined,
  now: Date,
): ProviderUsageWindow {
  if (!value || value.windowDurationMins === null || value.resetsAt === null) {
    throw new Error(`${name} window is missing duration or reset`);
  }
  const resetsAt = new Date(value.resetsAt * 1000);
  if (resetsAt.getTime() <= now.getTime()) throw new Error(`${name} window reset is not in the future`);
  const durationMs = value.windowDurationMins * 60_000;
  return {
    name,
    model,
    usedPercent: value.usedPercent,
    durationMs,
    resetsAt: resetsAt.toISOString(),
  };
}

/** Fixed Codex App Server stdio adapter. Each call checks version + generated
 * schema until one check passes, then keeps only that pass — a failed check is
 * re-run next call, so a hand-fixed CLI is picked up without restart (#1316).
 * Each call then initializes one stdio process and reads structured
 * account/rate-limit results. No token file, WebSocket, experimentalApi, or API
 * key fallback is involved. */
export function createCodexAppServerProbe(options: {
  executable: string;
  codexHome: string;
  command: CodexCliCommand;
  /** `command` を撃つ Board call の口の `inArea`。 */
  inArea: InArea;
  /** 版の照合の差し替え口(`compatibilityCheck`)。盤面は渡さない。 */
  pinnedVersion?: string;
}): CodexAppServerProbe {
  const { command, inArea } = options;
  // shortcut: concurrent calls before the first pass each run their own check; share the in-flight promise if that cost shows up
  let passed: { ok: true; cliVersion: string } | undefined;
  return async (now) => {
    const compatible = passed ?? await compatibilityCheck(options);
    if (!compatible.ok) {
      return {
        status: "unobservable",
        provider: "openai",
        cliVersion: compatible.cliVersion,
        reason: compatible.reason,
      };
    }
    passed = compatible;
    const input = [
      {
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "tidepool", version: "0.0.0" }, capabilities: {} },
      },
      { method: "initialized" },
      { id: 2, method: "account/read", params: { refreshToken: false } },
      { id: 3, method: "account/rateLimits/read", params: null },
      // hidden の id も走る(#1260 の実測)—— 既定の一覧で照合すると走る行が外れる
      { id: 4, method: "model/list", params: { includeHidden: true } },
    ].map((request) => JSON.stringify(request)).join("\n") + "\n";
    const ran = await tryReadAsync("codexAppServerCall", () =>
      inArea(EMPTY_HOME_PREFIX, (home) =>
        command(options.executable, ["app-server"], { env: probeEnv({ codexHome: options.codexHome, home }), input, until: respondedTo([1, 2, 3, 4]) })));
    if (!ran.ok) {
      return {
        status: "unobservable",
        provider: "openai",
        cliVersion: compatible.cliVersion,
        reason: `App Server probe failed: ${String(ran.reason)}`,
      };
    }
    const observed = ran.value;
    const failed = observed ? commandFailure(observed) : NO_PLACE_IN_AREA;
    if (!observed || failed) {
      return {
        status: "unobservable",
        provider: "openai",
        cliVersion: compatible.cliVersion,
        reason: `App Server probe failed: ${failed}`,
      };
    }
    const read = tryRead("codexResponse", (): CodexAppServerProbeResult => {
      const responses = parseResponses(observed.stdout);
      const unauthorized = (reason: string): CodexAppServerProbeResult =>
        ({ status: "unauthorized", provider: "openai", cliVersion: compatible.cliVersion, reason });

      initializeResponse.parse(resultOf(responses, 1, "initialize"));
      const account = accountResponse.parse(resultOf(responses, 2, "account/read"));
      // `requiresOpenaiAuth` は設定中の model provider の性質で login を語らない。読むのは
      // `false`(OpenAI 認証を使わない構成 = 盤面の前提外)のときだけ(ADR 0127 決定1)。
      // 前提外の構成では account の不在も login の証拠にならないので、先に観測不能へ倒す。
      if (!account.requiresOpenaiAuth) {
        throw new Error("configured model provider does not use OpenAI authentication");
      }
      // 不在(auth.json が無い)はここへ来ない —— probe の手前で pickup から外れる(ADR 0116 決定4)。
      // ここで account が無いのは、置いてあった資格情報が使えなくなったこと = 失効である。
      if (account.account === null) {
        return unauthorized("Codex credential is no longer usable: account/read reports no account");
      }

      const rateLimits = responses.get(3);
      if (rateLimits && "error" in rateLimits) {
        // vendor は fetch の失敗をすべて -32603 に畳むので、401 は message の文字列でしか見えない。
        // 照合は status line の綴りに絞る —— message には upstream の body がそのまま写るので、
        // 裸の 401 を拾うと 5xx の body 内の 401 で question が立つ。外れる方向は観測不能に、
        // 人間を呼ぶ側には倒さない(ADR 0127 決定2)。
        if (/\b401 Unauthorized\b/.test(rateLimits.error)) {
          return unauthorized(`Codex rejected the rate-limit read with HTTP 401: ${rateLimits.error}`);
        }
        throw new Error(`account/rateLimits/read failed: ${rateLimits.error}`);
      }
      if (account.account?.type !== "chatgpt" || account.account.planType === "unknown") {
        throw new Error("Codex account is not a known ChatGPT subscription plan");
      }
      const limits = rateLimitsResponse.parse(resultOf(responses, 3, "account/rateLimits/read"));
      if (limits.rateLimits.planType !== account.account.planType) {
        throw new Error("account and rate-limit plans contradict each other");
      }
      const buckets = Object.entries(limits.rateLimitsByLimitId ?? {});
      if (limits.rateLimits.limitId !== "codex") {
        throw new Error(`unexpected canonical rate-limit id ${limits.rateLimits.limitId}`);
      }
      if (buckets.some(([limitId]) => limitId !== "codex")) {
        throw new Error("unknown rate-limit id cannot be interpreted as a model");
      }
      const indexed = limits.rateLimitsByLimitId?.codex;
      if (
        indexed &&
        (
          indexed.limitId !== "codex" ||
          indexed.planType !== account.account.planType ||
          JSON.stringify(indexed.primary) !== JSON.stringify(limits.rateLimits.primary) ||
          JSON.stringify(indexed.secondary) !== JSON.stringify(limits.rateLimits.secondary)
        )
      ) {
        throw new Error("canonical indexed and backward-compatible rate limits contradict");
      }
      return {
        status: "observed",
        provider: "openai",
        cliVersion: compatible.cliVersion,
        plan: account.account.planType,
        windows: [
          normalizeWindow("primary", null, limits.rateLimits.primary, now()),
          normalizeWindow("secondary", null, limits.rateLimits.secondary, now()),
        ],
        // 一覧は最後に読む —— 失敗・ずれ・続きのページは observed を観測不能に倒すだけで、手前の分類を奪わない
        models: new Map(
          modelListResponse.parse(resultOf(responses, 4, "model/list")).data.map((entry) => [
            entry.id,
            entry.supportedReasoningEfforts.map((option) => option.reasoningEffort),
          ]),
        ),
      };
    });
    if (read.ok) return read.value;
    return {
      status: "unobservable",
      provider: "openai",
      cliVersion: compatible.cliVersion,
      reason: `App Server response drift: ${String(read.reason)}`,
    };
  };
}
