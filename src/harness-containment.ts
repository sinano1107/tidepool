import type { Clock } from "./clock.js";
import type { ContainmentCapability } from "./containment.js";
import type { Db } from "./db.js";
import { exactProtectedBranchRef, protectedBranch } from "./pickup-predicates.js";
import { openAllotmentStop, openQuarantineQuestion, registerQuarantine } from "./quarantine.js";
import type { Harness } from "./registry.js";
import { RegistryUnreadableError } from "./registry-unreadable-error.js";
import { PROJECT_SETTINGS_PATHS, recordedSettingsDisposition } from "./sandbox.js";
import { settleQuestionAsObserved, type Task } from "./tasks.js";
import { retriedOnce } from "./unobserved.js";
import type { WorkspaceConfig } from "./workspace.js";

export type HarnessContainmentCheck = (harness: Harness) => Promise<ContainmentCapability>;

export class UnhideableTaskSettingsError extends Error {}

const openUnobservableStop = (db: Db, harness: Harness): string | undefined => openQuarantineQuestion(db, "harnessContainmentUnobservable", harness)?.id;

/** 観測不能の question を、回答なしで解けたものとして閉じる。既に閉じていれば何もせず false。 */
const releaseUnobservableStop = (db: Db, questionId: string, harness: Harness, now: Date): boolean =>
  settleQuestionAsObserved(db, questionId, { kind: "quarantine_released", quarantine: "harnessContainmentUnobservable", value: harness }, now);

/** Persist the narrowest safe stop: one Confirmation per Harness, never a
 * board-wide halt. Another canonical route remains eligible in the same poll.
 * 破れか観測不能の question が開いていれば検査を撃たない —— 解くのは回答か、盤面の測り直しである(ADR 0537 決定4)。`onUnobservable` は観測不能の
 * 停止を立てたことを、測り直しを待たせる側へ知らせる。 */
export async function harnessContainmentPickupBlocked(
  db: Db,
  harness: Harness,
  check: HarnessContainmentCheck,
  now: () => Date,
  onUnobservable: (harness: Harness) => void = () => {},
): Promise<boolean> {
  const breached = () => openQuarantineQuestion(db, "harnessContainment", harness) !== undefined;
  if (breached() || openUnobservableStop(db, harness)) return true;
  const result = await retriedOnce(`harnessContainment ${harness}`, () => check(harness), () => !openAllotmentStop(db) && !breached());
  // 検査の間に、走っている session か Board call の口が破れの停止を立てうる —— 合格でも解けない(ADR 0537 決定1)
  if (breached()) return true;
  if (result.available) {
    // Codex の preflight の途中で Board call の口が立てた停止(ADR 0537 決定8)は、撃ち直しの合格が解く
    const stop = openUnobservableStop(db, harness);
    if (stop) releaseUnobservableStop(db, stop, harness, now());
    return false;
  }
  // ADR 0477 決定6: 検査の Board call が取り分に当たれば、開くのはその停止だけ。検査は停止が解けた後の pickup が撃ち直す
  if (openAllotmentStop(db)) return true;
  // ADR 0404 決定1: Quarantine は検査が答えた後に読んだ時刻を持つ
  registerQuarantine(db, result.unobservable ? "harnessContainmentUnobservable" : "harnessContainment", harness, result.reason, now());
  if (result.unobservable) onUnobservable(harness);
  return true;
}

const RECHECK_AFTER_MS = 5 * 60 * 1000;

/** 測り直しても答えを得られなかった観測不能の question の id。盤面(db)ごとに1つ。開いたままの question は起動時(ADR 0537 決定4)かその後の測り直しで印が付き直すので、再起動で消えてよい。 */
const rechecksWithoutAnswer = new WeakMap<Db, Set<string>>();
export const recheckGotNoAnswer = (db: Db, questionId: string): boolean => rechecksWithoutAnswer.get(db)?.has(questionId) ?? false;

export interface ContainmentRechecks {
  /** 開いている観測不能の question の、次の測り直しを待たせる。待っているか測っている間は何もしない。 */
  arm: (harness: Harness) => void;
  /** 開いていればその場で測り直して true、開いていなければ false。 */
  atStartup: (harness: Harness) => Promise<boolean>;
  stop: () => void;
}

/** 封じ込めの観測不能の停止を、盤面が poll の外で測り直して解く(ADR 0537 決定4)。撃ち直しはしない。`unused` は registry を読む。 */
export function startContainmentRechecks({ db, clock, check, unused, pollNow }: {
  db: Db;
  clock: Clock;
  check: HarnessContainmentCheck;
  unused: (harness: Harness) => boolean;
  pollNow: () => void;
}): ContainmentRechecks {
  /** question の id → 待ちを外す手。測っている間も残すので、1枚の question の測り直しは重ならない。 */
  const armed = new Map<string, () => void>();
  let stopped = false;
  const withoutAnswer = new Set<string>();
  rechecksWithoutAnswer.set(db, withoutAnswer);

  const recheck = async (questionId: string, harness: Harness): Promise<void> => {
    if (openUnobservableStop(db, harness) !== questionId) return;
    try {
      if (unused(harness)) {
        releaseUnobservableStop(db, questionId, harness, clock.now());
        return;
      }
    } catch (err) {
      if (!(err instanceof RegistryUnreadableError)) throw err;
      console.error(`[containment] the re-check of ${harness} was put off because the registry cannot be read: ${err.reason}`);
      return;
    }
    let result: ContainmentCapability | undefined;
    try {
      result = await check(harness);
    } finally {
      // 投げた検査も答えを得ていない。数えなければ、投げ続ける間は止まっていることが人間に届かない
      if (!result && !stopped && !openAllotmentStop(db)) withoutAnswer.add(questionId);
    }
    // ADR 0477 決定6: 取り分の停止が開いていれば、検査自身の Board call が当たったのかもしれない
    if (stopped || openAllotmentStop(db)) return;
    if (result.available) {
      if (releaseUnobservableStop(db, questionId, harness, clock.now())) pollNow();
    } else if (result.unobservable) {
      withoutAnswer.add(questionId);
      console.error(`[containment] the re-check of ${harness} got no answer: ${result.reason}`);
    } else {
      registerQuarantine(db, "harnessContainment", harness, result.reason, clock.now());
    }
  };
  const run = async (questionId: string, harness: Harness): Promise<void> => {
    armed.get(questionId)?.();
    armed.set(questionId, () => {});
    try {
      await recheck(questionId, harness);
    } finally {
      armed.get(questionId)?.(); // 測っている間に重なった測り直しが先に終われば、その待ちが残っている
      armed.delete(questionId);
      arm(harness);
    }
  };
  const arm = (harness: Harness): void => {
    if (stopped) return;
    const questionId = openUnobservableStop(db, harness);
    if (questionId === undefined || armed.has(questionId)) return;
    armed.set(questionId, clock.setTimeout(() => void run(questionId, harness), RECHECK_AFTER_MS));
  };
  return {
    arm,
    atStartup: async (harness) => {
      const questionId = openUnobservableStop(db, harness);
      if (questionId === undefined) return false;
      await run(questionId, harness);
      return true;
    },
    stop: () => {
      stopped = true;
      for (const cancel of armed.values()) cancel();
    },
  };
}

/** 組の検査(ADR 0259 決定1・5): この workspace で、この Harness の worker を封じ込められるか。Harness ごとに
 *  1つあり、worker の起動と workspace の封じ込めの question への回答時の検査が、同じそれを呼ぶ。Claude はこれ —— 名前の場所
 *  `namedPlace` の保護ブランチの tree(記録、`recordedSettingsDisposition`)に盤面が隠せない形があるか(ADR 0360 決定1・3)。
 *  Codex は skill の列挙と観測(`codexWorkspaceContainment`)—— 回答時は `CodexWorkspaceCheck` の形で受け取る。 */
export function claudeWorkspaceContainment(namedPlace: WorkspaceConfig): ContainmentCapability {
  const branch = protectedBranch(namedPlace);
  const ref = exactProtectedBranchRef(namedPlace);
  const shape = recordedSettingsDisposition(namedPlace.path, ref).unhideable;
  if (!shape) return { available: true };
  return {
    available: false,
    reason:
      `the recorded tree of ${ref} in the named place ${namedPlace.path} has ${shape.path} as a ${shape.type}, not a directory — ` +
      `the board cannot hide ${PROJECT_SETTINGS_PATHS.join(" or ")} behind it from the worker's CLI, ` +
      `so commit ${shape.path} as a directory on ${branch}`,
  };
}

/** ADR 0360 決定3 / ADR 0379 決定5: 面接室には人間の書き手が居ないので、Interview の root と受験者は保護ブランチに当て直さず常に task の失敗。 */
export const rereadsProtectedTip = (task: Pick<Task, "type" | "interview_target_id">): boolean => task.type !== "interview" && task.interview_target_id === null;

/** 組の停止か task の失敗か(ADR 0360 決定3 / ADR 0379 決定3・7、両 Harness の唯一の分け): task の tree が落ちた後、保護ブランチの tip でも
 *  落ちれば組を止める理由を返す。通ったか、当て直さなかった(undefined)なら task の失敗で undefined。 */
export const pairStopReason = (protectedTip: ContainmentCapability | undefined): string | undefined =>
  protectedTip && !protectedTip.available ? protectedTip.reason : undefined;

/** 回答時の (codex, workspace) の検査。Board call の口から組む(`createCodexWorkspaceCheck`)。`workspace.path` は検査する tree の checkout —— 回答は
 *  保護ブランチの tip か取り込む tip の使い捨ての checkout を渡す(ADR 0379 決定1)。 */
export type CodexWorkspaceCheck = (workspace: WorkspaceConfig) => Promise<ContainmentCapability>;
