import { BOARD_ACTOR_ID } from "./actor-id.js";
import { type BoardCallSetting, type BoardCallUsage, type ProbeBoardCallUse, type QuarantinableBoardCallUse, recordBoardCall } from "./board-call-usage.js";
import type { Db } from "./db.js";
import type { ResourceStop, RowRefusal, RowRefusalCause } from "./events.js";
import { loadExecutionSettingTable } from "./execution-setting.js";
import type { Provider } from "./provider.js";
import { CLAUDE_LOGIN_REPAIR, registerQuarantine, registerResourceStop, tableRowValue } from "./quarantine.js";
import { unsettledSql } from "./task-status.js";
import { registerTask } from "./tasks.js";

export const CLI_AUTH_EXPIRY_WARNING_TITLE = "Claude authentication token expires soon";

/** A probe that raised a model turn: what it ran on and the usage its envelope reported. Present only when the
 *  envelope carried usage (ADR 0299 決定3・4); the Provider-neutral caller writes the row (決定6). */
export interface ProbeBoardCall {
  boardCall?: { setting: BoardCallSetting; usage: BoardCallUsage };
}

/** Writes the probe's row when it raised a model turn — the Provider-neutral callers' one step (ADR 0299 決定3・6). */
export function recordProbeBoardCall(db: Db, use: ProbeBoardCallUse, { boardCall }: ProbeBoardCall, now: Date): void {
  if (boardCall) recordBoardCall(db, use, boardCall.setting, boardCall.usage, now);
}

export type CliAuthResult = (
  | { status: "authenticated" }
  | { status: "unauthorized" | "unknown"; reason: string }
) & ProbeBoardCall;

export type CliAuthCheck = () => Promise<CliAuthResult>;

/** 行の Quarantine の解除の門(ADR 0184 決定5): その model id を検査し直した判定。Claude CLI を喋る
 *  Provider は最小の1ターン(`refused` は行の拒否の証拠、`unauthorized` は認証失敗の証拠)、openai は model 一覧の読み直し
 *  (`refused` は一覧に無い)。 */
export type ModelProbeResult = (
  | { status: "runs" }
  | { status: "refused" | "unauthorized" | "unknown"; reason: string }
) & ProbeBoardCall;

/** `effort` を渡せばその effort でも検査する(ADR 0218 決定2)—— 今それを読むのは openai の一覧の読み直しだけ。 */
export type ModelProbe = (model: string, effort?: string) => Promise<ModelProbeResult>;

export const CLI_AUTH_EXPIRY_WARNING_INTERVAL_MS = 30 * 60 * 1000;
const CLI_AUTH_EXPIRY_WARNING_MS = 30 * 24 * 60 * 60 * 1000;
const CLAUDE_LOGIN_EXPIRY_WARNING_TITLE = "Claude login expires soon";
const CLAUDE_LOGIN_EXPIRY_WARNING_MS = 7 * 24 * 60 * 60 * 1000;
const SAME_LOGIN_EXPIRY_MS = 24 * 60 * 60 * 1000;
const ISO_EXPIRY = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

export function resolveCliAuthExpiry(value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const expiresAt = new Date(value);
  const date = ISO_EXPIRY.exec(value)?.[1];
  if (
    date === undefined ||
    !Number.isFinite(expiresAt.getTime()) ||
    new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date
  ) {
    console.warn(
      `[cli-auth] invalid TIDEPOOL_CLAUDE_TOKEN_EXPIRES_AT value ${JSON.stringify(value)}; ` +
        "advance expiry warning is disabled",
    );
    return undefined;
  }
  return expiresAt;
}

/** Structured evidence carried from a Claude CLI adapter to the board layer.
 * Callers must never infer this from an error-message substring. */
export class CliAuthError extends Error {}

/** 認証失敗の証拠を名指す理由の句、証拠が無ければ null。証拠は2つ: `result` envelope の `api_error_status: 401`(ADR 0070 決定4)と、
 *  状態番号の無い失敗で CLI が最後の合成の応答に付けた種類(`readRootSyntheticLine` の行の `error`)が `authentication_failed` であること
 *  (ADR 0542 決定1)。読むのは欄だけで、401 以外の番号が付いた失敗は種類が同じでも断定しない。 */
export function cliAuthFailure(envelope: unknown, syntheticError: unknown): string | null {
  const { is_error, api_error_status } = (envelope ?? {}) as { is_error?: unknown; api_error_status?: unknown };
  if (api_error_status === 401) return "API returned 401";
  if (is_error === true && api_error_status == null && syntheticError === "authentication_failed") {
    return "CLI reported authentication_failed with no API status";
  }
  return null;
}

/** 上限到達による中断(GLOSSARY.md / ADR 0104 決定2): Provider の側から返る
 *  確定的な上限到達の証拠は `result` envelope の `api_error_status: 429` 一点で
 *  ある。認証の述語と同じ posture で、"session limit" のような文言や stream 中の
 *  `rate_limit_event` からは推測しない。 */
export function isCapInterruptionEnvelope(value: unknown): boolean {
  return typeof value === "object" && value !== null && "api_error_status" in value && value.api_error_status === 429;
}

/** 行の拒否(GLOSSARY.md / ADR 0184 決定3・ADR 0187 決定1)の証拠の分類。Provider がその model id を
 *  断った証拠は `result` envelope の `api_error_status: 404` と、CLI の版の古さを名指すサーバの識別子
 *  `api_error_code: claude_code_version_too_old` の2つ。401 / 429 と同じ posture で、HTTP の 400・CLI の
 *  enum の `api_error`・`result` の本文・stderr の `unrecognized_model` からは推測しない。 */
export function rowRefusalCause(value: unknown): RowRefusalCause | null {
  if (typeof value !== "object" || value === null) return null;
  if ("api_error_status" in value && value.api_error_status === 404) return "api_404";
  if ("api_error_code" in value && value.api_error_code === "claude_code_version_too_old") return "cli_version_too_old";
  return null;
}

/** 行の拒否の証拠が Board call の理由に名指すもの(ADR 0184 決定3)。 */
export const ROW_REFUSAL_EVIDENCE: Record<RowRefusalCause, string> = {
  api_404: "API error 404 for this model id",
  cli_version_too_old: "API error code claude_code_version_too_old",
};

type RefusedRow = Pick<RowRefusal, "provider" | "model" | "cause">;

/** 表の行で撃つ Board call の result envelope が行の拒否の証拠だったこと(ADR 0202 決定1)。`CliAuthError` と同じく
 *  構造化された証拠で、呼び手は文言から推測しない。 */
export class RowRefusalError extends Error {
  constructor(
    readonly provider: Provider,
    readonly model: string,
    override readonly cause: RowRefusalCause,
  ) {
    super(`the ${provider} provider refused the execution-setting row ${provider} / ${model}: ${ROW_REFUSAL_EVIDENCE[cause]}`);
  }
}

/** 行の拒否の Quarantine を立てる共有の一歩(worker の spawn と Board call)。撃った行が表に残っているときだけ立てる ——
 *  表に無い行の Quarantine は直す行が無いまま開き、次の無関係な表の編集が解除の門1(ADR 0184 決定5)で決着させてしまう(#1265)。 */
export function quarantineRefusedRow(db: Db, refusal: RefusedRow, subject: string, now: Date): void {
  if (!loadExecutionSettingTable(db).some((row) => row.provider === refusal.provider && row.model === refusal.model)) return;
  registerQuarantine(
    db,
    "tableRow",
    tableRowValue(refusal.provider, refusal.model),
    `${subject} ended with ${ROW_REFUSAL_EVIDENCE[refusal.cause]}`,
    now,
    refusal.cause,
  );
}

/** Board call が断られたら Quarantine を立て、true を返す(ADR 0202 決定2・5 / ADR 0205): 行の拒否は行の Quarantine、
 *  認証失敗は anthropic の Provider 認証の Quarantine(Board call は anthropic 固定)。true のとき呼び手は失敗に数えず
 *  (ADR 0202 決定3)、対象の側には何も書かない。 */
export function quarantineBoardCallRefusal(db: Db, err: unknown, use: QuarantinableBoardCallUse, taskId: string | undefined, now: Date): boolean {
  const subject = `The ${use.replaceAll("_", " ")} Board call${taskId === undefined ? "" : ` for task ${taskId}`}`;
  if (err instanceof CliAuthError) quarantineCliAuthForProvider(db, "anthropic", now, `${subject} ended with an authentication failure`);
  else if (err instanceof RowRefusalError) quarantineRefusedRow(db, err, subject, now);
  else return false;
  return true;
}

export function quarantineCliAuthFailure(db: Db, err: unknown, now: Date): void {
  if (err instanceof CliAuthError) quarantineCliAuthForProvider(db, "anthropic", now);
}

/** ADR 0098: the machine classification of an authentication failure routes by the spawn/call-time
 * Provider fact, never by parsing prose from an error. Every Provider is a
 * resource-scoped quarantine; unrelated Provider workers continue. 返すのは止めた資源(ADR 0331 決定4)。 */
export function quarantineCliAuthForProvider(db: Db, provider: Provider, now: Date, reason?: string): ResourceStop {
  const stop = cliAuthStop(provider, reason);
  return registerResourceStop(db, stop.quarantine, stop.value, stop.reason, now);
}

/** 認証失敗が止める資源の値だけ —— 登録は撃つ側の step に置き、値は束へ先に渡す(ADR 0342 決定6)。 */
export function cliAuthStop(
  provider: Provider,
  reason = `A worker session or Board call returned an authentication failure while speaking the ${provider} provider`,
): ResourceStop {
  return { quarantine: "providerAuth", value: provider, reason };
}

/** ADR 0542 決定2: `/login` の期限の7日前に、期限ごとに1度だけ知らせる。過去の期限は検知の側が扱う。CLI は token の更新のたびに
 *  期限を計算し直してわずかにずらしうるので、記録済みの期限との差が1日以内なら同じ期限とみなす。 */
export function warnClaudeLoginExpiry(db: Db, expiresAt: Date | undefined, now: Date): void {
  if (expiresAt === undefined) return;
  const expiry = expiresAt.getTime();
  const left = expiry - now.getTime();
  if (left <= 0 || left > CLAUDE_LOGIN_EXPIRY_WARNING_MS) return;
  // 題で絞るのは、長期 token の警告も同じ列に期限を記録するから
  const warned = db
    .prepare(
      `SELECT 1 FROM tasks WHERE title = ? AND question_cli_auth_expiry IS NOT NULL
         AND (${unsettledSql("status")} OR ABS(question_cli_auth_expiry - ?) <= ?) LIMIT 1`,
    )
    .get(CLAUDE_LOGIN_EXPIRY_WARNING_TITLE, expiry, SAME_LOGIN_EXPIRY_MS);
  if (warned !== undefined) return;
  registerTask(
    db,
    {
      type: "question",
      title: CLAUDE_LOGIN_EXPIRY_WARNING_TITLE,
      purpose:
        `The Claude login this board runs on expires at ${expiresAt.toISOString()}. ` +
        "Log in again before then to avoid stopping agent pickup:\n\n" +
        `1. ${CLAUDE_LOGIN_REPAIR}\n` +
        "2. Return to this question and record whether you logged in again.",
      completion_criteria: "The upcoming Claude login expiry has been acknowledged",
      question: [
        {
          title: "Have you logged in to Claude again?",
          options: ["logged in again", "acknowledged — I will log in later"],
          recommendation: "logged in again",
        },
      ],
      question_kind: { kind: "cli_auth_expiry_warning", expiry },
    },
    now,
    BOARD_ACTOR_ID,
    "board",
  );
}

export function warnCliAuthExpiry(db: Db, expiresAt: Date | undefined, now: Date): void {
  const expiry = expiresAt?.getTime();
  if (
    expiry === undefined ||
    expiry - now.getTime() > CLI_AUTH_EXPIRY_WARNING_MS ||
    db
      .prepare("SELECT 1 FROM tasks WHERE question_cli_auth_expiry = ? LIMIT 1")
      .get(expiry) !== undefined
  ) {
    return;
  }
  registerTask(
    db,
    {
      type: "question",
      title: CLI_AUTH_EXPIRY_WARNING_TITLE,
      purpose:
        `The configured Claude authentication token expires at ${new Date(expiry).toISOString()}. ` +
        "Rotate it before then to avoid stopping agent pickup:\n\n" +
        "1. Run `claude setup-token` and complete the browser authorization.\n" +
        "2. Update `CLAUDE_CODE_OAUTH_TOKEN` in `/etc/default/tidepool`. Set " +
        "`TIDEPOOL_CLAUDE_TOKEN_EXPIRES_AT` to the new expiry date if you want the next " +
        "advance warning.\n" +
        "3. Restart the service with `sudo systemctl restart tidepool`.\n" +
        "4. Return to this question and record whether rotation is complete.",
      completion_criteria: "The upcoming Claude token expiry has been acknowledged",
      question: [
        {
          title: "What is the token rotation status?",
          options: ["token rotated", "acknowledged — I will rotate it later"],
          recommendation: "token rotated",
        },
      ],
      question_kind: { kind: "cli_auth_expiry_warning", expiry },
    },
    now,
    BOARD_ACTOR_ID,
    "board",
  );
}
