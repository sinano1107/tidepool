/** 封じ込め能力(GLOSSARY.md: Containment capability)の共通部分。このホストで
 *  worker の封じ込めが成立しているかを答える2種類の問いを束ねる:
 *
 *  1. **worker 容器の機構前提が成立するか**(ADR 0099)。
 *  2. **自分の人間面が無認証リクエストを拒むか**(組み上がった自分自身の配線。
 *     ADR 0036 / issue #154)— 自分の人間ポートへ実際に1回撃って 401 を見る。
 *
 *  Harness ごとの fs sandbox と tool surface は各 adapter が
 *  `HarnessContainmentCheck` として証明する。この共通検査を各 adapter の答えに
 *  前置した4問の結果が Harness quarantine に落ちるため、共通部分の不成立は全
 *  Harness が同じ原因で止まる集積であって、別の盤面全体停止ではない。
 *
 *  2番目の検査が「token ファイルが読めた」ではないのが要点である。前者は自分の
 *  コードを信じるだけだが、後者は listen したリスナー・ミドルウェアの順序・
 *  credential の解決までを一度に測る。 */
import { constants } from "node:os";
import type { Db } from "./db.js";
import type { ResourceStop } from "./events.js";
import { quarantineUnlessClear, registerResourceStop } from "./quarantine.js";
import { CAPABILITY_PROBE_TIMEOUT_MS, type SandboxCapability } from "./sandbox.js";
import { tryReadAsync } from "./unattended-failure.js";

/** 成立か、不成立か観測不能(`unobservable`)ならその理由か。fs 検査(`SandboxCapability`)と同じ形を使う —
 *  「どの問いが成立していないか」は reason の文面が担うのであって、型では
 *  ない。 */
export type ContainmentCapability = SandboxCapability;

/** 封じ込め能力の検査。人間面や CLI probe が非同期なので Promise を返す。 */
export type ContainmentCheck = () => Promise<ContainmentCapability>;

/** 自己検査が撃つ先: **認証があれば 200 を返すパス**(ADR 0036)。存在しない
 *  パスを撃つと、認証が丸ごと外れていても 404 が返って「200 ではないから無事」に
 *  見えてしまう。 */
export const HUMAN_SURFACE_PROBE_PATH = "/api/tasks";

/** 「まだ測っていない」を「測って無事」と読ませないための fail-closed の答え。
 *  listen 前(= 撃つ相手がまだ無い)にゲートが引かれたときだけここに落ちる。 */
const UNPROBED: ContainmentCapability = {
  available: false,
  reason:
    "the board's own human surface has not been probed yet — the listener was not up when the " +
    "containment check ran, so whether an unauthenticated request is refused is unknown",
};

/** Harnesses share the container runtime and the Board's human surface, while
 * each adapter proves its own sandbox and tool surface. This result is
 * prepended to each Harness check; it does not create a separate board-wide
 * stop (GLOSSARY.md: Containment capability). */
export function composeCommonContainment(
  containerRuntime: () => SandboxCapability,
  humanSurface: () => Promise<ContainmentCapability> | undefined,
): ContainmentCheck {
  return async () => {
    const container = containerRuntime();
    if (!container.available) return container;
    return (await humanSurface()) ?? UNPROBED;
  };
}

/** 自己検査の失敗が「応答が無い」(接続の失敗か timeout)か。fetch は接続の失敗を、errno か undici の socket の code を持つ cause で言う ——
 *  code の無い TypeError や URL の読み損ねは盤面のバグで、観測不能に数えない(ADR 0537 決定2)。 */
function gotNoResponse(error: unknown): boolean {
  if (error instanceof DOMException) return error.name === "TimeoutError";
  const code = error instanceof TypeError && (error.cause as { code?: string } | undefined)?.code;
  return typeof code === "string" && (code === "UND_ERR_SOCKET" || code in constants.errno);
}

/** 人間面の自己検査: 自分の人間ポートへ**無認証で1回**撃ち、401 が返ることを
 *  確かめる(ADR 0036)。
 *
 *  401 **だけ**を合格にする。「200 でなければ合格」にすると、404 や 500 —
 *  つまり穴が別のパスに移っただけ・盤面が壊れているだけの状態 — を通してしまう。
 *  応答が無ければ観測不能とする(ADR 0537 決定2): 測れなかったことは「無事」ではない。 */
export async function checkHumanSurfaceRefusesAnonymous(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ContainmentCapability> {
  const answered = await tryReadAsync("humanSurfaceProbe", () =>
    fetchImpl(url, {
      method: "GET",
      // credential を1つも提示しない — 測るのは「無認証で撃ったら断られるか」
      // 毎回新しい接続で撃つ: 使い回すと、event loop が塞がった間に期限の切れた接続に
      // 当たり、壊れていない封じ込めを不成立と読む
      headers: { connection: "close" },
      // 上限は fs 半分の probe と同じ1つの定数(sandbox.ts)。無制限の fetch は、
      // 詰まったときに poll ごと止めて「止まっている理由が出ないまま盤面が沈黙
      // する」という、fail-closed より悪い状態を作る。
      signal: AbortSignal.timeout(CAPABILITY_PROBE_TIMEOUT_MS),
    }),
  );
  // 読み切って接続を閉じさせる(`connection: close` でも、大きな応答を読み残すと
  // 接続は開いたままで、poll のたびに1本ずつ溜まる)
  const probed = answered.ok ? await tryReadAsync("humanSurfaceProbe", () => answered.value.arrayBuffer()) : answered;
  const status = answered.ok ? answered.value.status : undefined;
  // 401 以外の応答は、本文を読み切れなくても破れの答えである(ADR 0537 決定2)
  if (!probed.ok && (status === undefined || status === 401)) {
    // 接続の失敗(TypeError: fetch failed)は、何が起きたかを cause だけが持つ
    const { cause } = probed.reason as { cause?: { code?: string; message?: string } };
    const why = cause ? `; cause: ${[cause.code, cause.message].filter(Boolean).join(": ")}` : "";
    return {
      available: false,
      ...(gotNoResponse(probed.reason) && { unobservable: true as const }),
      reason:
        `the board could not probe its own human surface at ${url} (${String(probed.reason)}${why}) — ` +
        "whether an unauthenticated request is refused is unknown, and unknown is not safe",
    };
  }
  if (status === 401) return { available: true };
  // 人間面に worker から届くこと・token が無いときの fail-open は ADR 0036
  return {
    available: false,
    reason:
      `the board's own human surface answered an unauthenticated GET ${url} with ${status}, ` +
      "not 401 — the WebUI, /api and the management MCP mounted there are reachable by anything " +
      "that can reach this port, worker sessions included. The usual cause is a " +
      "missing or unusable token hash: the board then fail-opens the human surface on purpose, " +
      "and this gate is the half that keeps it safe",
  };
}

/** ADR 0033 の fail-closed stop を issue #154 が広げたもの。quarantineWorkspace /
 *  quarantineAgent の host-wide 版で、封じ込めが成立しないホストは盤面全体の
 *  pickup を止め(封じ込めはホストと盤面自身の性質なので、止められるより狭い
 *  資源が存在しない)、Tidepool 名義の確認型 question を1枚立てる。返すのは止めた資源(ADR 0331 決定4)。 */
export function quarantineContainment(db: Db, reason: string, now: Date): ResourceStop {
  return registerResourceStop(db, "containment", null, reason, now);
}

/** pickup ゲート: worker を1枚も spawn してよくない間 true。検査が初めて落ちた
 *  ときにだけ確認 question を登録する(立っている question が手前で短絡する —— 直った
 *  だけでは pickup は再開せず、人間の確認回答だけが唯一の門になる)。
 *
 *  **pickup ゲートは fail-closed、人間面は fail-open**(auth.ts)。この非対称は
 *  ADR 0036 の意図であって取りこぼしではない — 「統一」しないこと。 */
export function containmentPickupBlocked(
  db: Db,
  capability: ContainmentCheck,
  now: () => Date,
): Promise<boolean> {
  return quarantineUnlessClear(db, "containment", null, capability, now);
}
