import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import type { BoardCall, BoardCallSpec } from "../src/board-call.js";
import {
  CODEX_APP_SERVER_LIMIT_MS,
  CODEX_APP_SERVER_VERSION,
  type CodexCliCommand,
  checkCodexCliVersion,
  codexCommandThrough,
  createCodexAppServerProbe,
  probeEnv,
} from "../src/codex-app-server.js";
import { ProcessContainers } from "../src/process-container.js";
import { asBoardCall, containerHarness, FakeContainerRuntime, FakeWorkerArea, inTempArea, passthroughContainers } from "./fakes.js";
import { stubHostEnvDecoys } from "./harness.js";
import { tempDir } from "./temp-dir.js";

afterEach(() => vi.unstubAllEnvs());

function writeCompatibleSchemas(out: string): void {
  mkdirSync(join(out, "v2"), { recursive: true });
  writeFileSync(
    join(out, "ClientRequest.json"),
    JSON.stringify({
      oneOf: [
        {
          required: ["id", "method", "params"],
          properties: { method: { enum: ["account/read"] }, params: { type: "object" } },
        },
        {
          required: ["id", "method"],
          properties: {
            method: { enum: ["account/rateLimits/read"] },
            params: { anyOf: [{ $ref: "#/definitions/GetAccountRateLimitsParams" }, { type: "null" }] },
          },
        },
        {
          required: ["id", "method", "params"],
          properties: { method: { enum: ["model/list"] }, params: { $ref: "#/definitions/ModelListParams" } },
        },
      ],
      definitions: {
        ModelListParams: {
          properties: {
            cursor: { type: ["string", "null"] },
            includeHidden: { type: ["boolean", "null"] },
            limit: { type: ["integer", "null"] },
          },
        },
      },
    }),
  );
  writeFileSync(
    join(out, "v2", "ModelListResponse.json"),
    JSON.stringify({
      required: ["data"],
      title: "ModelListResponse",
      properties: {
        data: { items: { $ref: "#/definitions/Model" }, type: "array" },
        nextCursor: { type: ["string", "null"] },
      },
      definitions: {
        Model: {
          required: ["defaultReasoningEffort", "description", "displayName", "hidden", "id", "isDefault", "model", "supportedReasoningEfforts"],
          properties: {
            id: { type: "string" },
            model: { type: "string" },
            hidden: { type: "boolean" },
            supportedReasoningEfforts: { items: { $ref: "#/definitions/ReasoningEffortOption" }, type: "array" },
          },
        },
        ReasoningEffortOption: {
          required: ["description", "reasoningEffort"],
          properties: { description: { type: "string" }, reasoningEffort: { $ref: "#/definitions/ReasoningEffort" } },
        },
        ReasoningEffort: { minLength: 1, type: "string" },
      },
    }),
  );
  writeFileSync(
    join(out, "v2", "GetAccountResponse.json"),
    JSON.stringify({
      required: ["requiresOpenaiAuth"],
      title: "GetAccountResponse",
      properties: { requiresOpenaiAuth: { type: "boolean" } },
      definitions: {
        Account: {
          oneOf: [
            {
              required: ["email", "planType", "type"],
              properties: { type: { enum: ["chatgpt"] } },
            },
          ],
        },
        PlanType: {
          enum: [
            "free", "go", "plus", "pro", "prolite", "promax", "team",
            "self_serve_business_prolite", "self_serve_business_usage_based", "business", "ent26",
            "enterprise_cbp_automation", "enterprise_cbp_usage_based", "enterprise", "edu", "edu_plus", "edu_pro", "sci", "sci_plus",
            "unknown",
          ],
        },
      },
    }),
  );
  writeFileSync(
    join(out, "v2", "GetAccountRateLimitsResponse.json"),
    JSON.stringify({
      required: ["rateLimits"],
      title: "GetAccountRateLimitsResponse",
      properties: { rateLimits: { allOf: [{ $ref: "#/definitions/RateLimitSnapshot" }] } },
      definitions: {
        RateLimitSnapshot: {
          properties: {
            limitId: { type: ["string", "null"] },
            planType: { $ref: "#/definitions/PlanType" },
            primary: { anyOf: [{ $ref: "#/definitions/RateLimitWindow" }, { type: "null" }] },
            secondary: { anyOf: [{ $ref: "#/definitions/RateLimitWindow" }, { type: "null" }] },
          },
        },
        RateLimitWindow: {
          required: ["usedPercent"],
          properties: {
            usedPercent: { type: "integer" },
            windowDurationMins: { type: ["integer", "null"] },
            resetsAt: { type: ["integer", "null"] },
          },
        },
      },
    }),
  );
}

// ADR 0358 決定1・2・5: Codex の Board call の env は worker と同じ土台 + CODEX_HOME と起動の HOME だけ —— API key は列挙に無いので届かず
// (ADR 0098)、task を持たないので TMPDIR も無い(OS 既定)
it("Codex の probe env は列挙と完全一致し、host の囮は届かない", () => {
  stubHostEnvDecoys();
  vi.stubEnv("CODEX_API_KEY", "decoy-codex-api-key");

  expect(probeEnv({ codexHome: "/board/codex-home", home: "/tmp/launch-home" })).toStrictEqual({
    PATH: "/usr/bin:/bin",
    // ADR 0510 決定2: Codex の起動の HOME は盤面の HOME でなく、その起動のもの
    HOME: "/tmp/launch-home",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    CODEX_HOME: "/board/codex-home",
  });
});

it("fixed Codex app-server stdio returns authenticated, normalized primary and secondary windows", async () => {
  vi.stubEnv("OPENAI_API_KEY", "must-not-reach-codex");
  vi.stubEnv("CODEX_API_KEY", "must-not-reach-codex");
  const root = await tempDir("tidepool-codex-probe-");
  const { command, calls } = fakeCodex({
    rows: [
      { id: 1, result: { userAgent: "codex_cli_rs/0.147.0", platformFamily: "unix", platformOs: "macos", codexHome: root } },
      {
        id: 2,
        result: {
          account: { type: "chatgpt", email: "worker@example.invalid", planType: "plus" },
          requiresOpenaiAuth: true,
        },
      },
      {
        id: 3,
        result: {
          rateLimits: {
            limitId: "codex",
            planType: "plus",
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 18_001 },
            secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: 604_801 },
          },
        },
      },
      {
        id: 4,
        result: {
          data: [
            { id: "gpt-5.6-sol", model: "gpt-5.6-sol", hidden: false, supportedReasoningEfforts: efforts("low", "max", "ultra") },
            { id: "gpt-reserve", model: "gpt-reserve", hidden: true, supportedReasoningEfforts: efforts("low", "xhigh") },
          ],
          nextCursor: null,
        },
      },
    ],
  });

  const result = await createCodexAppServerProbe({
    inArea: inTempArea,
    executable: "/opt/tidepool/bin/codex",
    codexHome: root,
    command,
  })(() => new Date(1_000));

  expect(result).toEqual({
    status: "observed",
    provider: "openai",
    cliVersion: CODEX_APP_SERVER_VERSION,
    plan: "plus",
    windows: [
      {
        name: "primary",
        model: null,
        usedPercent: 25,
        durationMs: 18_000_000,
        resetsAt: "1970-01-01T05:00:01.000Z",
      },
      {
        name: "secondary",
        model: null,
        usedPercent: 40,
        durationMs: 604_800_000,
        resetsAt: "1970-01-08T00:00:01.000Z",
      },
    ],
    // hidden の id も走る(#1260 の実測)ので、一覧は includeHidden: true で読む。effort は一覧が広告したまま(語彙の外の ultra も)
    models: new Map([
      ["gpt-5.6-sol", ["low", "max", "ultra"]],
      ["gpt-reserve", ["low", "xhigh"]],
    ]),
  });
  expect(calls.map((call) => call.args.slice(0, 2))).toEqual([
    ["--version"],
    ["app-server", "generate-json-schema"],
    ["app-server"],
  ]);
  expect(calls[2]!.env).toMatchObject({ CODEX_HOME: root });
  // ADR 0510 決定2: どの起動も、呼び出しごとに作って消す空の HOME を受ける —— 盤面の HOME は渡さない
  for (const home of calls.map((call) => call.env.HOME!)) {
    expect(home).not.toBe(process.env.HOME);
    expect(existsSync(home)).toBe(false);
  }
  expect(calls[2]!.env.OPENAI_API_KEY).toBeUndefined();
  expect(calls[2]!.env.CODEX_API_KEY).toBeUndefined();
  const requests = calls[2]!.input!.trim().split("\n").map((line) => JSON.parse(line));
  expect(requests).toEqual([
    {
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "tidepool", version: "0.0.0" }, capabilities: {} },
    },
    { method: "initialized" },
    { id: 2, method: "account/read", params: { refreshToken: false } },
    { id: 3, method: "account/rateLimits/read", params: null },
    { id: 4, method: "model/list", params: { includeHidden: true } },
  ]);
});

// 0.174.0 の実測(#4036): chatgpt の account は `workspaceName`(string か null)を運び、plan に `sci` / `sci_plus` が増えた
it("a 0.174.0 chatgpt account with a workspace name and a sci_plus plan reads as observed", async () => {
  const result = await probe([
    INITIALIZED,
    { id: 2, result: { account: { type: "chatgpt", email: null, planType: "sci_plus", workspaceName: "Lab" }, requiresOpenaiAuth: true } },
    { ...RATE_LIMITS, result: { ...RATE_LIMITS.result, rateLimits: { ...RATE_LIMITS.result.rateLimits, planType: "sci_plus" } } },
    MODEL_LIST,
  ]);

  expect(result).toMatchObject({ status: "observed", plan: "sci_plus" });
});

// 盤面は `params: null` を送る —— 生成 schema がそれを受けなくなったら drift(0.163.0 では object か null)
it("a rate-limits request whose params no longer admits null reads as schema drift", async () => {
  const { command } = fakeCodex({
    drift: (out) => {
      const path = join(out, "ClientRequest.json");
      const requests = JSON.parse(readFileSync(path, "utf8"));
      requests.oneOf[1].properties.params = { $ref: "#/definitions/GetAccountRateLimitsParams" };
      writeFileSync(path, JSON.stringify(requests));
    },
  });

  const result = await createCodexAppServerProbe({ executable: "/opt/tidepool/bin/codex", codexHome: "/tmp/codex", command, inArea: inTempArea })(
    () => new Date(1_000),
  );

  expect(result).toMatchObject({ status: "unobservable", reason: "required App Server method or response schema drifted" });
});

it("version or generated response-schema drift fails closed before App Server usage is trusted", async () => {
  for (const drift of ["version", "schema"] as const) {
    const root = await tempDir("tidepool-codex-probe-");
    // version の周回は schema を互換のまま残す。両方ずらすと version 検査が無くても schema 側で倒れて通ってしまう。
    const { command, calls } = fakeCodex(
      drift === "version"
        ? { version: "codex-cli 0.148.0", rows: [] }
        : {
            drift: (out) =>
              writeFileSync(
                join(out, "v2", "GetAccountResponse.json"),
                JSON.stringify({
                  title: "GetAccountResponse",
                  required: ["requiresOpenaiAuth"],
                  properties: { requiresOpenaiAuth: { type: "string" } },
                }),
              ),
            rows: [],
          },
    );

    const result = await createCodexAppServerProbe({
      inArea: inTempArea,
      executable: "/opt/tidepool/bin/codex",
      codexHome: root,
      command,
    })(() => new Date(1_000));
    const appServerCalls = callsTo(calls, "appServer");

    expect(result).toMatchObject({ status: "unobservable", provider: "openai" });
    expect(appServerCalls).toBe(0);
  }
});

it.each([
  [
    "ModelListResponse の data が Model の配列でない",
    (out: string) =>
      writeFileSync(
        join(out, "v2", "ModelListResponse.json"),
        JSON.stringify({
          required: ["models"],
          title: "ModelListResponse",
          properties: { models: { type: "array" }, nextCursor: { type: ["string", "null"] } },
        }),
      ),
  ],
  [
    "Model が supportedReasoningEfforts を持たない",
    (out: string) => {
      const path = join(out, "v2", "ModelListResponse.json");
      const list = JSON.parse(readFileSync(path, "utf8"));
      list.definitions.Model.required = list.definitions.Model.required.filter((key: string) => key !== "supportedReasoningEfforts");
      writeFileSync(path, JSON.stringify(list));
    },
  ],
  [
    "model/list の params が includeHidden を持たない",
    (out: string) => {
      const path = join(out, "ClientRequest.json");
      const requests = JSON.parse(readFileSync(path, "utf8"));
      delete requests.definitions.ModelListParams.properties.includeHidden;
      writeFileSync(path, JSON.stringify(requests));
    },
  ],
])("model/list の生成 schema のずれは App Server を読む前に観測不能に倒れる: %s", async (_case, drift) => {
  const { command, calls } = fakeCodex({ drift, rows: [] });

  const result = await createCodexAppServerProbe({ executable: "/opt/tidepool/bin/codex", codexHome: "/tmp/codex", command, inArea: inTempArea })(
    () => new Date(1_000),
  );
  const appServerCalls = callsTo(calls, "appServer");

  expect(result).toMatchObject({ status: "unobservable", reason: "required App Server method or response schema drifted" });
  expect(appServerCalls).toBe(0);
});

type CodexBranch = "version" | "schema" | "appServer";
const branchOf = (args: string[]): CodexBranch => (args[0] === "--version" ? "version" : args[1] === "generate-json-schema" ? "schema" : "appServer");
type FakeCodexOptions = { version?: string; schemaFails?: boolean; drift?: (out: string) => void; rows?: unknown[] };

/** 版・schema 生成・app-server 応答の3枝を差し替えられる codex。省略した枝は適合する。
 *  options は呼び出しのたびに読むので、呼び出しの合間に書き換えて枝を切り替えられる。 */
function fakeCodex(options: FakeCodexOptions = {}) {
  const calls: Array<{ branch: CodexBranch; args: string[]; input?: string; env: NodeJS.ProcessEnv }> = [];
  const command: CodexCliCommand = async (_executable, args, { input, env }) => {
    const branch = branchOf(args);
    calls.push({ branch, args, input, env });
    if (branch === "version") {
      return { exitCode: 0, stdout: `${options.version ?? CODEX_APP_SERVER_VERSION}\n`, stderr: "" };
    }
    if (branch === "schema") {
      if (options.schemaFails) return { exitCode: 1, stdout: "", stderr: "schema generation crashed" };
      const out = args[args.indexOf("--out") + 1]!;
      writeCompatibleSchemas(out);
      options.drift?.(out);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    const rows = options.rows ?? [INITIALIZED, SIGNED_IN, RATE_LIMITS, MODEL_LIST];
    return { exitCode: 0, stderr: "", stdout: rows.map((row) => JSON.stringify(row)).join("\n") };
  };
  return { command, calls };
}

const callsTo = (calls: Array<{ branch: CodexBranch }>, branch: CodexBranch) =>
  calls.filter((call) => call.branch === branch).length;

const INITIALIZED = {
  id: 1,
  result: { userAgent: "codex_cli_rs/0.147.0", platformFamily: "unix", platformOs: "macos", codexHome: "/tmp/codex" },
};
const SIGNED_IN = {
  id: 2,
  result: { account: { type: "chatgpt", email: null, planType: "plus" }, requiresOpenaiAuth: true },
};

const probe = (rows: unknown[]) =>
  createCodexAppServerProbe({
    inArea: inTempArea,
    executable: "/opt/tidepool/bin/codex",
    codexHome: "/tmp/codex",
    command: fakeCodex({ rows }).command,
  })(() => new Date(1_000));

it.each([
  [
    "account/read が account を持たない",
    [INITIALIZED, { id: 2, result: { account: null, requiresOpenaiAuth: true } }],
    "account/read reports no account",
  ],
  [
    "account はあるが rateLimits/read が HTTP 401 で拒否される(token の失効)",
    [
      INITIALIZED,
      SIGNED_IN,
      {
        id: 3,
        error: {
          code: -32603,
          message:
            "failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: " +
            '401 Unauthorized; content-type=text/plain; body={ "code": "unauthorized_unknown" }',
        },
      },
    ],
    "HTTP 401",
  ],
])("Codex の失効の証拠は2つあり、どちらも openai の unauthorized になる: %s", async (_case, rows, evidence) => {
  expect(await probe(rows)).toMatchObject({
    status: "unauthorized",
    provider: "openai",
    cliVersion: CODEX_APP_SERVER_VERSION,
    reason: expect.stringContaining(evidence),
  });
});

const RATE_LIMITS = {
  id: 3,
  result: {
    rateLimits: {
      limitId: "codex",
      planType: "plus",
      primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 18_001 },
      secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: 604_801 },
    },
  },
};
/** `model/list` の Model の `supportedReasoningEfforts`(codex-cli 0.147.0 の生成 schema の形)。 */
function efforts(...values: string[]) {
  return values.map((reasoningEffort) => ({ reasoningEffort, description: `${reasoningEffort} reasoning` }));
}
const MODEL_LIST = {
  id: 4,
  result: { data: [{ id: "gpt-5.6-sol", model: "gpt-5.6-sol", hidden: false, supportedReasoningEfforts: efforts("high") }], nextCursor: null },
};

it.each([
  [
    // どの id が無言だったかを reason が名指しする —— zod の invalid_type は id:1 と id:2 で同一文面で、
    // 保存された reason から区別できなかった(#706)。
    "initialize の応答が欠落",
    [SIGNED_IN, RATE_LIMITS],
    "initialize returned no response",
  ],
  [
    "initialize が error",
    [{ id: 1, error: { code: -32603, message: "session already initialized" } }, SIGNED_IN, RATE_LIMITS],
    "initialize failed",
  ],
  [
    "account/read が error",
    [INITIALIZED, { id: 2, error: { code: -32603, message: "auth manager unavailable" } }, RATE_LIMITS],
    "account/read failed",
  ],
  [
    "rateLimits/read が 401 以外の error(network 断)",
    [
      INITIALIZED,
      SIGNED_IN,
      { id: 3, error: { code: -32603, message: "failed to fetch codex rate limits: connection refused" } },
    ],
    "connection refused",
  ],
  [
    // message には upstream の body がそのまま写る —— 裸の 401 を拾うと、失効していないのに
    // 確認 question が立つ。照合が外れる方向は観測不能でなければならない(ADR 0127 決定2)。
    "rateLimits/read が 5xx で、その body の中に 401 が写っている",
    [
      INITIALIZED,
      SIGNED_IN,
      {
        id: 3,
        error: {
          code: -32603,
          message:
            "failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: " +
            '500 Internal Server Error; content-type=application/json; body={ "upstream": { "status": 401 } }',
        },
      },
    ],
    "500 Internal Server Error",
  ],
  [
    // 他は observed の形そのもの —— 観測不能にしているのは requiresOpenaiAuth: false だけ。
    "OpenAI 認証を使わない provider 構成(requiresOpenaiAuth: false)",
    [
      INITIALIZED,
      { id: 2, result: { account: { type: "chatgpt", email: null, planType: "plus" }, requiresOpenaiAuth: false } },
      RATE_LIMITS,
    ],
    "does not use OpenAI authentication",
  ],
  [
    // account の不在と requiresOpenaiAuth: false が同時に立つ唯一の組 —— 読む順が逆だと
    // unauthorized になり、設定の事実で quarantine の question が立つ。
    "前提外の provider 構成で account も無い(requiresOpenaiAuth: false かつ account: null)",
    [INITIALIZED, { id: 2, result: { account: null, requiresOpenaiAuth: false } }, RATE_LIMITS],
    "does not use OpenAI authentication",
  ],
  // model 一覧が読めないときは行を照合しない —— Quarantine を立てず provider 全体の fail-closed に倒す(ADR 0184 決定3)
  [
    "model/list が error",
    [INITIALIZED, SIGNED_IN, RATE_LIMITS, { id: 4, error: { code: -32603, message: "models manager unavailable" } }],
    "model/list failed",
  ],
  [
    "model/list の応答が schema からずれている",
    [INITIALIZED, SIGNED_IN, RATE_LIMITS, { id: 4, result: { models: ["gpt-5.6-sol"] } }],
    "\"data\"",
  ],
  [
    "model/list にページの続きがある",
    [INITIALIZED, SIGNED_IN, RATE_LIMITS, { ...MODEL_LIST, result: { ...MODEL_LIST.result, nextCursor: "page-2" } }],
    "nextCursor",
  ],
])("失効と言い切れない観測は確認 question を立てず観測不能に留まる: %s", async (_case, rows, cause) => {
  expect(await probe(rows)).toMatchObject({
    status: "unobservable",
    provider: "openai",
    reason: expect.stringContaining(cause),
  });
});

// 各行が名前どおりの条件で落ちていることを reason で留める —— 揃って "unobservable" に
// なるだけの assert では、分類を取り違えても行は緑のまま残る(#706)。
it.each([
  ["unknown plan", "unknown", "unknown", true, true, "not a known ChatGPT subscription plan"],
  ["missing primary", "plus", "plus", false, true, "primary window is missing duration or reset"],
  ["contradictory plan", "plus", "pro", true, true, "account and rate-limit plans contradict each other"],
])("unknown, missing, or contradictory structured plan/rate data fails closed: %s", async (
  _case,
  accountPlan,
  ratePlan,
  primary,
  secondary,
  cause,
) => {
  const window = { usedPercent: 10, windowDurationMins: 300, resetsAt: 18_001 };
  const result = await probe([
    INITIALIZED,
    { id: 2, result: { account: { type: "chatgpt", email: null, planType: accountPlan }, requiresOpenaiAuth: true } },
    {
      id: 3,
      result: {
        rateLimits: {
          limitId: "codex",
          planType: ratePlan,
          ...(primary && { primary: window }),
          ...(secondary && { secondary: window }),
        },
      },
    },
  ]);

  expect(result).toMatchObject({ status: "unobservable", reason: expect.stringContaining(cause) });
});

// idle の窓は backend が自分の時計で「今 + 窓幅」を返すので、reset は probe の往復と秒への丸めの
// ぶん必ず pickup 時刻 + 窓幅を超える。窓幅以内という上限は vendor の契約ではない(ADR 0128 決定3)。
it("reset が pickup 時刻 + 窓幅を往復ぶん超えていても観測として通る", async () => {
  const result = await probe([
    INITIALIZED,
    SIGNED_IN,
    {
      id: 3,
      result: {
        rateLimits: {
          limitId: "codex",
          planType: "plus",
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 18_003 },
          secondary: { usedPercent: 0, windowDurationMins: 10_080, resetsAt: 604_803 },
        },
      },
    },
    MODEL_LIST,
  ]);

  // Idle の除外は scheduler 側なので、窓は observed の結果に残る。
  expect(result).toMatchObject({
    status: "observed",
    windows: [
      { name: "primary", usedPercent: 0, durationMs: 18_000_000, resetsAt: "1970-01-01T05:00:03.000Z" },
      { name: "secondary", usedPercent: 0, durationMs: 604_800_000, resetsAt: "1970-01-08T00:00:03.000Z" },
    ],
  });
});

it("accepts the validated codex indexed view but does not guess that unknown limit ids are models", async () => {
  const root = await tempDir("tidepool-codex-probe-");
  const { command } = fakeCodex({
    rows: [
      { id: 1, result: { userAgent: "codex_cli_rs/0.147.0", platformFamily: "unix", platformOs: "macos", codexHome: root } },
      { id: 2, result: { account: { type: "chatgpt", email: null, planType: "plus" }, requiresOpenaiAuth: true } },
      {
        id: 3,
        result: {
          rateLimits: {
            limitId: "codex",
            planType: "plus",
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 18_001 },
            secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: 604_801 },
          },
          rateLimitsByLimitId: {
            codex: {
              limitId: "codex",
              planType: "plus",
              primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 18_001 },
              secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: 604_801 },
            },
          },
        },
      },
      MODEL_LIST,
    ],
  });

  const result = await createCodexAppServerProbe({
    inArea: inTempArea,
    executable: "/opt/tidepool/bin/codex",
    codexHome: root,
    command,
  })(() => new Date(1_000));

  expect(result.status === "observed" && result.windows.map(({ name, model, usedPercent }) => ({
    name,
    model,
    usedPercent,
  }))).toEqual([
    { name: "primary", model: null, usedPercent: 10 },
    { name: "secondary", model: null, usedPercent: 20 },
  ]);

  const unknownLimit: CodexCliCommand = async (executable, args, options) => {
    const base = await command(executable, args, options);
    if (args[0] !== "app-server" || args[1] === "generate-json-schema") return base;
    const messages = base.stdout.split("\n").map((line) => JSON.parse(line));
    messages[2].result.rateLimitsByLimitId["gpt-5.4-mini"] = {
      limitId: "gpt-5.4-mini",
      planType: "plus",
      primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 18_001 },
      secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: 604_801 },
    };
    return { ...base, stdout: messages.map((message) => JSON.stringify(message)).join("\n") };
  };
  await expect(
    createCodexAppServerProbe({
      inArea: inTempArea,
      executable: "/opt/tidepool/bin/codex",
      codexHome: root,
      command: unknownLimit,
    })(() => new Date(1_000)),
  ).resolves.toMatchObject({ status: "unobservable", provider: "openai" });
});

/** `--version` / `generate-json-schema` / `app-server` を argv で分ける使い捨ての codex。
 *  app-server は実物と同じく EOF で打ち切る —— 応答は次の tick 以降に書き、EOF を受けたら
 *  書き残しを捨ててその場で exit する。stdin を即閉じると1行も返らない(#706 の実測)。 */
function writeFakeCodex(root: string): string {
  const schemas = join(root, "schemas");
  writeCompatibleSchemas(schemas);
  const responses = {
    1: { userAgent: "codex_cli_rs/0.147.0", platformFamily: "unix", platformOs: "macos", codexHome: root },
    2: { account: { type: "chatgpt", email: null, planType: "plus" }, requiresOpenaiAuth: true },
    3: {
      rateLimits: {
        limitId: "codex",
        planType: "plus",
        primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 18_001 },
        secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: 604_801 },
      },
    },
    4: MODEL_LIST.result,
  };
  const executable = join(root, "codex.cjs");
  writeFileSync(
    executable,
    `#!/usr/bin/env node
const { cpSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write(${JSON.stringify(`${CODEX_APP_SERVER_VERSION}\n`)});
} else if (args[1] === "generate-json-schema") {
  cpSync(${JSON.stringify(schemas)}, args[args.indexOf("--out") + 1], { recursive: true });
} else {
  const responses = ${JSON.stringify(responses)};
  let buffered = "";
  process.stdin.setEncoding("utf8").on("data", (chunk) => {
    buffered += chunk;
    const lines = buffered.split("\\n");
    buffered = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const { id } = JSON.parse(line);
      if (typeof id !== "number") continue;
      setTimeout(() => process.stdout.write(JSON.stringify({ id, result: responses[id] }) + "\\n"), 10);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
`,
  );
  chmodSync(executable, 0o755);
  return executable;
}

it("app-server の stdin は応答が揃うまで開いたままで、上限を待たずに observed を返す", async () => {
  const root = await tempDir("tidepool-codex-probe-");
  const startedAt = Date.now();

  const result = await createCodexAppServerProbe({
    inArea: inTempArea,
    executable: writeFakeCodex(root),
    codexHome: root,
    command: codexCommandThrough(
      containerHarness(passthroughContainers()).boardCall,
      "Codex App Server probe",
      CODEX_APP_SERVER_LIMIT_MS,
    ),
  })(() => new Date(1_000));

  expect(result).toMatchObject({ status: "observed", provider: "openai", plan: "plus" });
  expect(Date.now() - startedAt).toBeLessThan(10_000);
}, 20_000);

it("口が答えを返さなかった App Server probe は観測不能に倒れる(Provider 単位の fail-closed)", async () => {
  const runtime = new FakeContainerRuntime();
  runtime.scriptPreflight("cgroup v2 is not mounted at /sys/fs/cgroup");
  const { boardCall } = containerHarness(new ProcessContainers(runtime, new FakeWorkerArea()));

  const result = await createCodexAppServerProbe({
    inArea: inTempArea,
    executable: "/opt/tidepool/bin/codex",
    codexHome: "/nonexistent/codex-home",
    command: codexCommandThrough(boardCall, "Codex App Server probe", CODEX_APP_SERVER_LIMIT_MS),
  })(() => new Date(1_000));

  expect(result).toMatchObject({ status: "unobservable", provider: "openai", cliVersion: null });
});

it("Codex の版の照合は trim した `codex --version` と CODEX_APP_SERVER_VERSION の完全一致", async () => {
  expect(await checkCodexCliVersion(async () => `${CODEX_APP_SERVER_VERSION}\n`)).toEqual({ available: true });
  expect(await checkCodexCliVersion(async () => "codex-cli 0.148.0\n")).toEqual({
    available: false,
    reason: `expected ${CODEX_APP_SERVER_VERSION}, observed codex-cli 0.148.0`,
  });
  // 前方一致は一致ではない
  expect((await checkCodexCliVersion(async () => `${CODEX_APP_SERVER_VERSION}-beta`)).available).toBe(false);
});

// 失敗の形は実物の execFile に作らせる(Claude の照合は tool-surface-containment.test.ts)
const run = async (command: string, args: string[], options = {}) => (await promisify(execFile)(command, args, options)).stdout;

it.each([
  ["timeout", () => run("sleep", ["5"], { timeout: 20 }), /was ended before it answered/],
  ["signal での終了", () => run(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]), /was ended before it answered/],
  ["正常に終わって出力が空", () => run(process.execPath, ["-e", ""]), /exited normally and printed nothing/],
  ["正常に終わって空白だけの出力", () => run(process.execPath, ["-e", "console.log(' ')"]), /exited normally and printed nothing/],
  ["0 以外の exit", () => run(process.execPath, ["-e", "console.error('boom'); process.exit(3)"]), /exited 3: .*boom/s],
  ["実行できない file の起動(EACCES)", () => run(fileURLToPath(import.meta.url), ["--version"]), /could not be started \(EACCES\)/],
  ["起動の失敗(EMFILE)", () => Promise.reject(Object.assign(new Error("spawn codex EMFILE"), { code: "EMFILE" })), /could not be started \(EMFILE\)/],
])("`codex --version` の読みが %s なら観測不能 — 理由は何が起きたかを言う(ADR 0537 追記 #5522)", async (_, read, happened) => {
  const result = await checkCodexCliVersion(read);
  expect(result).toEqual({ available: false, unobservable: true, reason: expect.stringMatching(happened) });
  expect(result.available === false && result.reason).toContain("`codex --version`");
});

it.each([
  ["版でない出力", async () => "Welcome to Codex!\n", "Welcome to Codex!"],
  ["起動の失敗(ENOENT)", () => run("tidepool-no-such-binary", ["--version"]), "ENOENT"],
  ["`code` の無い例外", () => Promise.reject(new Error("timed out: SIGTERM")), "timed out: SIGTERM"],
  ["node 自身の例外(ERR_OUT_OF_RANGE)", () => run("sleep", ["0"], { timeout: -1 }), "out of range"],
])("`codex --version` の読みが %s なら観測不能ではなく不成立(ADR 0537 追記 #5522)", async (_, read, cause) => {
  expect(await checkCodexCliVersion(read)).toEqual({ available: false, reason: expect.stringContaining(cause) });
});

/** 呼び出しごとに版と schema 生成のふるまいを切り替え、互換性検査の再実行を数える fake。 */
function switchableCodex(initial: FakeCodexOptions = {}) {
  const state = {
    ...initial,
    get versionCalls() {
      return callsTo(calls, "version");
    },
    get schemaCalls() {
      return callsTo(calls, "schema");
    },
  };
  const { command, calls } = fakeCodex(state);
  const probe = createCodexAppServerProbe({ executable: "/opt/tidepool/bin/codex", codexHome: "/tmp/codex", command, inArea: inTempArea });
  return { state, probe: () => probe(() => new Date(1_000)) };
}

it("版の不一致で観測不能になった互換性検査は保持されず、版が直れば次の呼び出しで observed に戻る", async () => {
  const codex = switchableCodex({ version: "codex-cli 0.148.0" });
  expect(await codex.probe()).toMatchObject({
    status: "unobservable",
    cliVersion: "codex-cli 0.148.0",
    reason: `expected ${CODEX_APP_SERVER_VERSION}, observed codex-cli 0.148.0`,
  });

  codex.state.version = CODEX_APP_SERVER_VERSION;
  expect(await codex.probe()).toMatchObject({ status: "observed", cliVersion: CODEX_APP_SERVER_VERSION });
  expect(codex.state).toMatchObject({ versionCalls: 2, schemaCalls: 1 });
});

it("schema 生成の失敗は保持されず、次の呼び出しが検査をやり直して observed を返す", async () => {
  const codex = switchableCodex({ schemaFails: true });
  expect(await codex.probe()).toMatchObject({
    status: "unobservable",
    cliVersion: CODEX_APP_SERVER_VERSION,
    reason: expect.stringContaining("schema generation failed"),
  });

  codex.state.schemaFails = false;
  expect(await codex.probe()).toMatchObject({ status: "observed" });
  expect(codex.state).toMatchObject({ versionCalls: 2, schemaCalls: 2 });
});

it("版上げの適合試験が渡す固定の版は版の照合だけを差し替え、観測した版を cliVersion として返す(#1385)", async () => {
  const { command } = fakeCodex({ version: "codex-cli 0.151.0" });
  const result = await createCodexAppServerProbe({
    inArea: inTempArea,
    executable: "/opt/tidepool/bin/codex",
    codexHome: "/tmp/codex",
    command,
    pinnedVersion: "codex-cli 0.151.0",
  })(() => new Date(1_000));

  expect(result).toMatchObject({ status: "observed", cliVersion: "codex-cli 0.151.0" });
});

it("差し替えた固定の版の下でも、生成 schema のずれは App Server を読む前に観測不能に倒れる(#1385)", async () => {
  const { command, calls } = fakeCodex({
    version: "codex-cli 0.151.0",
    drift: (out) => rmSync(join(out, "v2", "ModelListResponse.json")),
  });
  const result = await createCodexAppServerProbe({
    inArea: inTempArea,
    executable: "/opt/tidepool/bin/codex",
    codexHome: "/tmp/codex",
    command,
    pinnedVersion: "codex-cli 0.151.0",
  })(() => new Date(1_000));

  // 版の不一致の理由(`expected …, observed …`)でなく schema の理由で倒れる —— 版の照合は差し替え済み
  expect(result).toMatchObject({
    status: "unobservable",
    cliVersion: "codex-cli 0.151.0",
    reason: expect.stringContaining("generated schema"),
  });
  expect(callsTo(calls, "appServer")).toBe(0);
});

it("互換性検査が一度通れば、以後の呼び出しは版も schema も読み直さない", async () => {
  const codex = switchableCodex();
  expect(await codex.probe()).toMatchObject({ status: "observed" });
  expect(await codex.probe()).toMatchObject({ status: "observed" });
  expect(codex.state).toMatchObject({ versionCalls: 1, schemaCalls: 1 });
});

const thrown = new Error("the mouth broke");

it.each<[string, CodexBranch, string | null, string]>([
  ["版の読み", "version", null, "version check failed: Error: the mouth broke"],
  ["schema の生成", "schema", CODEX_APP_SERVER_VERSION, "could not inspect generated schema: Error: the mouth broke"],
  ["App Server の呼び出し", "appServer", CODEX_APP_SERVER_VERSION, "App Server probe failed: Error: the mouth broke"],
])("口が投げたら、reject でも同期の throw でも、probe は投げずに観測不能を答える: %s", async (_, broken, cliVersion, reason) => {
  const { command } = fakeCodex();
  const breaking = (fail: () => Promise<never>): CodexCliCommand => (executable, args, options) => (branchOf(args) === broken ? fail() : command(executable, args, options));
  const answers = [
    breaking(() => Promise.reject(thrown)),
    breaking(() => {
      throw thrown;
    }),
  ].map((failing) => createCodexAppServerProbe({ inArea: inTempArea, executable: "codex", codexHome: "/tmp/codex", command: failing })(() => new Date(1_000)));

  const unobservable = { status: "unobservable", provider: "openai", cliVersion, reason };
  expect(await Promise.all(answers)).toEqual([unobservable, unobservable]);
});

it("App Server の置き場を作る口が同期に投げても、probe は投げずに観測不能を答える", async () => {
  let ready = true;
  const inArea = ((prefix, use) => {
    if (!ready) throw thrown;
    return inTempArea(prefix, use);
  }) as typeof inTempArea;
  const probe = createCodexAppServerProbe({ inArea, executable: "codex", codexHome: "/tmp/codex", command: fakeCodex().command });
  expect(await probe(() => new Date(1_000))).toMatchObject({ status: "observed" });

  ready = false;

  expect(await probe(() => new Date(1_000))).toEqual({
    status: "unobservable",
    provider: "openai",
    cliVersion: CODEX_APP_SERVER_VERSION,
    reason: "App Server probe failed: Error: the mouth broke",
  });
});

it("App Server の応答が読めなければ、投げずに応答のずれとして観測不能を答える", async () => {
  expect(await probe([{ ...INITIALIZED, result: undefined, error: { message: "not ready" } }])).toEqual({
    status: "unobservable",
    provider: "openai",
    cliVersion: CODEX_APP_SERVER_VERSION,
    reason: "App Server response drift: Error: initialize failed: not ready",
  });
});

it("読まずに exit した process の stdin への書き込みが落ちても、口は exit code と stderr を答える", async () => {
  const call = asBoardCall(async (_spec: BoardCallSpec, read: (proc: unknown) => (exitCode: number) => unknown) => {
    const proc = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    const answer = read(proc);
    proc.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    return answer(3);
  });

  const answered = codexCommandThrough(call, "Codex App Server probe", CODEX_APP_SERVER_LIMIT_MS)("codex", ["app-server"], { env: {}, input: "{}", until: () => false });

  expect(await answered).toEqual({ exitCode: 3, stdout: "", stderr: "" });
});

/** spec の cwd と、呼ばれた瞬間のその中身を写し取る偽の口。`fails` なら口が throw する。 */
function cwdRecordingCall(fails = false) {
  const seen = { calls: 0, cwd: "", entries: [] as string[] };
  const call = asBoardCall(async (spec: BoardCallSpec) => {
    Object.assign(seen, { calls: seen.calls + 1, cwd: spec.cwd, entries: readdirSync(spec.cwd) });
    if (fails) throw new Error("口が落ちた");
    return { exitCode: 0, stdout: "", stderr: "" };
  });
  return { call, seen };
}

const runAppServer = (call: BoardCall) =>
  codexCommandThrough(call, "Codex App Server probe", CODEX_APP_SERVER_LIMIT_MS)("codex", ["app-server"], { env: {} });

it("App Server の Board call は盤面の cwd ではなく、呼び出しの最中だけ存在する空のディレクトリで走る(ADR 0206)", async () => {
  const { call, seen } = cwdRecordingCall();

  await runAppServer(call);

  expect(seen.calls).toBe(1);
  expect(seen.cwd).not.toBe(process.cwd());
  expect(seen.entries).toEqual([]);
  expect(existsSync(seen.cwd)).toBe(false);
});

it("App Server の Board call の空の cwd は、口が throw したあとにも残らない(ADR 0206)", async () => {
  const { call, seen } = cwdRecordingCall(true);

  await expect(runAppServer(call)).rejects.toThrow("口が落ちた");

  expect(existsSync(seen.cwd)).toBe(false);
});
