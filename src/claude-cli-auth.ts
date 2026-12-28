import { type BoardCall, readOutput } from "./board-call.js";
import type { BoardCallSetting } from "./board-call-usage.js";
import { envelopeUsageSchema, readBoardCallStream } from "./claude-board-call-runner.js";
import { claudeBoardCallSpec } from "./claude-board-call-spec.js";
import {
  answerBoardCallEnv,
  boardCallEnv,
  MoonshotApiKeyMissingError,
  moonshotCliAuthEnv,
  pinnedModelFlags,
} from "./claude-worker.js";
import {
  type CliAuthCheck,
  type CliAuthResult,
  isCapInterruptionEnvelope,
  type ModelProbe,
  type ModelProbeResult,
  type ProbeBoardCall,
  rowRefusalCause,
} from "./cli-auth.js";
import type { RowRefusalCause } from "./events.js";
import { MOONSHOT_DEFAULT_MODEL } from "./execution-setting.js";
import { parseStreamLine } from "./stream-json.js";

export interface CliAuthCommandResult {
  exitCode: number | null;
  stdout: string;
}

export type CliAuthCommand = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => Promise<CliAuthCommandResult>;

// 認証 probe(Claude / moonshot)の上限 —— 最小1ターンのモデル呼び出しが冷えた
// CLI の起動込みで収まる幅に取る。
const CLI_AUTH_PROBE_LIMIT_MS = 60_000;

/** `CliAuthCommand` の本番の実装: 1回を Board call の口に通す(ADR 0136 決定2)。読み手はどれもホストの CLI 自身の
 *  認証を観測する probe なので、姿勢は `ambient`(ADR 0341 決定1)。
 *  口が答えを返さなかったときは exit code も stdout も無い観測に写す —— 分類は
 *  「JSON envelope が無い」= 判定不能に倒れ、認証失敗とは読まれない。 */
export const cliAuthCommandThrough =
  (call: BoardCall, kind: string): CliAuthCommand =>
  async (command, args, options) =>
    (await call(
      claudeBoardCallSpec({ kind, posture: "ambient", command, args, cwd: options.cwd, env: options.env, limitMs: CLI_AUTH_PROBE_LIMIT_MS }),
      readOutput,
    )) ?? { exitCode: null, stdout: "" };

/** The cheap row the Claude probes that raise a model turn run on: the authentication probe and the nested-discovery probe. */
export const CLAUDE_PROBE_SETTING: BoardCallSetting = { provider: "anthropic", model: "haiku", effort: "low" };

/** The real authentication probe (ADR 0070). It makes one minimal model call
 * because `claude auth status` validates only credential origin, not whether
 * the token can authenticate. This is a probe Board call, so it deliberately
 * does not declare an empty tool surface. */
export function createClaudeCliAuthCheck(command: CliAuthCommand): CliAuthCheck {
  return () =>
    runAuthProbe(
      command,
      CLAUDE_PROBE_SETTING,
      [
        ...pinnedModelFlags(CLAUDE_PROBE_SETTING.model, CLAUDE_PROBE_SETTING.effort),
        // ADR 0475 決定1: 予算上限は1ターンを切れず、成功した認証を判定不能に化けさせるだけ —— 支出は1ターンと時間上限で抑える
        "--max-turns",
        "1",
      ],
      answerBoardCallEnv(),
    );
}

/** When the host CLI's own login expires, as the CLI reports it without calling a model (ADR 0542 決定2); undefined when it
 *  reports none. The report also carries the account's email and organisation, so nothing but the date leaves this function. */
export function createClaudeLoginExpiryRead(command: CliAuthCommand): () => Promise<Date | undefined> {
  return async () => {
    const { stdout } = await command("claude", ["auth", "status"], { cwd: process.cwd(), env: boardCallEnv() });
    const reported = parseStreamLine(stdout)?.loginExpiresAt;
    if (typeof reported !== "string") return undefined;
    const expiresAt = new Date(reported);
    return Number.isNaN(expiresAt.getTime()) ? undefined : expiresAt;
  };
}

/** The moonshot-speaking twin of the probe above (issue #446 / ADR 0097 決定2):
 *  the re-verification a provider-auth Confirmation question's answer fires
 *  before it is accepted. Human-originated, so this is one of ADR 0077's
 *  sanctioned active checks — never on a timer. Same machine judgement;
 *  the only difference is the provider the probe speaks. A missing key file
 *  is already the definitive answer — no credential can authenticate — so it
 *  classifies as unauthorized without spending a billed probe call. */
export function createMoonshotCliAuthCheck(
  keyFile: string | undefined,
  command: CliAuthCommand,
): CliAuthCheck {
  return async (): Promise<CliAuthResult> => {
    let env: NodeJS.ProcessEnv;
    try {
      env = moonshotCliAuthEnv(keyFile);
    } catch (err) {
      if (err instanceof MoonshotApiKeyMissingError) {
        return { status: "unauthorized", reason: err.message };
      }
      throw err;
    }
    // ADR 0475 決定1: 予算上限は1ターンを切れず、成功した認証を判定不能に化けさせるだけ —— 支出は1ターンと時間上限で抑える
    return runAuthProbe(
      command,
      { provider: "moonshot", model: MOONSHOT_DEFAULT_MODEL, effort: null },
      ["--max-turns", "1"],
      env,
    );
  };
}

/** 行の Quarantine の回答時の probe(ADR 0184 決定5): 認証 probe と同じ形に、その id の
 *  `--model` を付ける。 */
export function createClaudeModelProbe(command: CliAuthCommand): ModelProbe {
  return (model) => {
    const setting: BoardCallSetting = { provider: "anthropic", model, effort: "low" };
    return runModelProbe(
      command,
      setting,
      [...pinnedModelFlags(setting.model, setting.effort), "--max-turns", "1"],
      answerBoardCallEnv(),
    );
  };
}

/** moonshot の双子。model は worker の spawn と同じく `--model` と `ANTHROPIC_MODEL` の両方に載せる
 *  (どちらが勝っても同じ id を測る)。鍵ファイルが無ければ認証 probe と同じく unauthorized。 */
export function createMoonshotModelProbe(keyFile: string | undefined, command: CliAuthCommand): ModelProbe {
  return async (model) => {
    let env: NodeJS.ProcessEnv;
    try {
      env = { ...moonshotCliAuthEnv(keyFile), ANTHROPIC_MODEL: model };
    } catch (err) {
      if (err instanceof MoonshotApiKeyMissingError) return { status: "unauthorized", reason: err.message };
      throw err;
    }
    const setting: BoardCallSetting = { provider: "moonshot", model, effort: null };
    return runModelProbe(
      command,
      setting,
      ["--model", setting.model, "--max-turns", "1"],
      env,
    );
  };
}

/** 回答の拒否(409)の本文は「… still cannot run: 」の後にこの理由を載せる。 */
const MODEL_PROBE_REFUSAL_REASON: Record<RowRefusalCause, string> = {
  api_404: "API returned 404 for this model id",
  cli_version_too_old:
    "this board's Claude Code CLI is older than this model requires (API error code claude_code_version_too_old)",
};

async function runModelProbe(
  command: CliAuthCommand,
  setting: BoardCallSetting,
  extraArgs: string[],
  env: NodeJS.ProcessEnv,
): Promise<ModelProbeResult> {
  const { exitCode, envelope, authFailure, ...probeCall } = await probeEnvelope(command, setting, extraArgs, env);
  if (envelope === null) return { status: "unknown", reason: "probe did not return a JSON envelope" };
  if (authFailure !== null) return { status: "unauthorized", reason: authFailure };
  const refusal = rowRefusalCause(envelope);
  if (refusal !== null) return { status: "refused", reason: MODEL_PROBE_REFUSAL_REASON[refusal] };
  if (exitCode === 0 && envelope.is_error !== true && typeof envelope.result === "string") return { status: "runs", ...probeCall };
  return { status: "unknown", reason: "probe did not return a successful result", ...probeCall };
}

/** The probe's result envelope and authentication-failure evidence, with its row per `probeBoardCall`. stream-json, because the
 *  kind of failure the CLI reports is on a line the json format drops (ADR 0542 決定1). */
async function probeEnvelope(
  command: CliAuthCommand,
  setting: BoardCallSetting,
  extraArgs: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number | null; envelope: Record<string, unknown> | null; authFailure: string | null } & ProbeBoardCall> {
  const { exitCode, stdout } = await command(
    "claude",
    ["-p", "Reply with the single word OK.", "--output-format", "stream-json", "--verbose", ...extraArgs],
    { cwd: process.cwd(), env },
  );
  const { envelope, authFailure } = readBoardCallStream(stdout);
  return { exitCode, envelope, authFailure, ...probeBoardCall(envelope, authFailure !== null, setting) };
}

/** A probe's row from its result envelope: set only when the envelope reported usage and is neither an authentication failure,
 *  a row refusal nor a 429 — those are the observation itself, not a turn's spend (ADR 0299 決定4・追記). */
export function probeBoardCall(envelope: Record<string, unknown> | null, authFailed: boolean, setting: BoardCallSetting): ProbeBoardCall {
  const usage =
    authFailed || rowRefusalCause(envelope) !== null || isCapInterruptionEnvelope(envelope)
      ? undefined
      : envelopeUsageSchema.safeParse(envelope).data;
  return usage ? { boardCall: { setting, usage } } : {};
}

async function runAuthProbe(
  command: CliAuthCommand,
  setting: BoardCallSetting,
  extraArgs: string[],
  env: NodeJS.ProcessEnv,
): Promise<CliAuthResult> {
  const { exitCode, envelope, authFailure, ...probeCall } = await probeEnvelope(command, setting, extraArgs, env);
  if (envelope === null) {
    return { status: "unknown", reason: "probe did not return a JSON envelope" };
  }
  if (authFailure !== null) {
    return { status: "unauthorized", reason: authFailure };
  }
  if (exitCode === 0 && envelope.is_error !== true && typeof envelope.result === "string") {
    return { status: "authenticated", ...probeCall };
  }
  return { status: "unknown", reason: "probe did not return a successful authentication result", ...probeCall };
}
